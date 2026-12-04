/**
 * Dispatch — same model as Agent 4:
 *   - Attempt 1 is placed instantly from MDR's webhook (mdrWebhook.ts calls
 *     processRequest for that one request), with no calling-window gate.
 *   - The cron cycle (index.ts, every 5 min) only picks requests that are not
 *     stopped AND already have at least one attempt — attempts 2-4 and
 *     callbacks. A request with zero attempts belongs to the webhook, so the
 *     two never process a new request concurrently. Cron dials are
 *     calling-window gated, except carrier-requested callbacks.
 *   - POST /dispatch/run (API key; ?dryRun=true) runs the same cron cycle.
 *
 * processRequest, in order:
 *   1. Webhook path only: MDR /responded up front (a re-sent webhook may
 *      need to lift an MDR-only stop even when nothing is due).
 *   2. Next attempt number from existing attempts; max MAX_CALL_ATTEMPTS (4).
 *   3. Due time: the callback time if the last attempt booked one, else the
 *      cadence. Attempt 1 from the webhook and callbacks skip the window.
 *   4. At most MAX_DIALS_PER_CYCLE real dials per cron cycle (checked before
 *      asking MDR, so deferred requests cost no MDR request).
 *   5. Cron path: MDR /responded right before dialing (MDR rule: "before
 *      every call"). should_call=false → mark local stop_call (reason
 *      prefixed MDR_STOP_PREFIX) and skip. A FAILED check → skip this time
 *      only (fail safe, never dial blind), don't mark stopped.
 *   6. Create the attempt (unique index = idempotent), then dial.
 *
 * Every failure is caught per request and recorded as a result entry — one
 * bad request never stops the rest of the cycle.
 */
import { Router } from "express";
import { RateConfirmationRequest, RateConfirmationCallAttempt } from "../db/models/index.js";
import { checkCarrierResponded } from "../mdr/api.js";
import { computeAttemptSchedule, MAX_CALL_ATTEMPTS } from "./cadence.js";
import { isWithinCallingWindow } from "./callingWindow.js";
import { buildCallVariables, buildVoicemailMessage, resolveTimezone } from "./callVariables.js";
import { FIRST_MESSAGE } from "../assistant/prompt.js";
import { createOutboundCall, toE164 } from "../vapi/calls.js";
import { env } from "../config/env.js";
import { requireApiKey } from "./auth.js";

export const dispatchRouter = Router();

type Result = Record<string, unknown>;

/** Call results that end outreach for this request — never dial again after one. */
export const FINAL_RESULTS = new Set(["accepted", "declined", "wrong_contact"]);

/**
 * Prefix for stops that came from MDR's /responded. Unlike our own stops,
 * these can be lifted: if MDR re-sends the webhook and /responded now says
 * should_call=true, we dial again.
 */
export const MDR_STOP_PREFIX = "Stopped by MDR (/responded)";
export const isMdrStop = (reason: unknown) => typeof reason === "string" && reason.startsWith(MDR_STOP_PREFIX);

function maxDialsPerCycle(): number {
  const n = Number(process.env.MAX_DIALS_PER_CYCLE);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 5;
}

let cycleInProgress = false;

export async function runDispatchCycle(dryRun: boolean): Promise<
  { ok: true; dryRun: boolean; summary: Record<string, number>; results: Result[] } | { ok: false; error: string }
> {
  if (cycleInProgress) return { ok: false, error: "A dispatch cycle is already in progress — skipping this run." };
  cycleInProgress = true;

  try {
    let requests;
    try {
      // The cron only picks requests that already have at least one attempt.
      // Attempt 1 belongs to the webhook alone; the unique
      // {uniqueId, attemptNumber} index stays as the backstop.
      const withAttempts = await RateConfirmationCallAttempt.distinct("uniqueId");
      requests = await RateConfirmationRequest.find({ stop_call: false, unique_id: { $in: withAttempts } }).sort({ createdAt: 1 });
    } catch (err) {
      console.error("dispatch: failed to fetch requests:", err);
      return { ok: false, error: `Failed to fetch requests: ${(err as Error)?.message}` };
    }

    const results: Result[] = [];
    const budget = { remaining: maxDialsPerCycle() };
    for (const request of requests) {
      try {
        await processRequest(request, results, dryRun, budget);
      } catch (err) {
        console.error(`dispatch: unexpected failure for request ${request?.unique_id}:`, err);
        results.push({ uniqueId: request?.unique_id, outcome: "error", error: (err as Error)?.message });
      }
    }

    const summary = results.reduce<Record<string, number>>((acc, r) => {
      const key = String(r.outcome);
      acc[key] = (acc[key] ?? 0) + 1;
      return acc;
    }, {});
    return { ok: true, dryRun, summary, results };
  } finally {
    cycleInProgress = false;
  }
}

dispatchRouter.post("/run", requireApiKey, async (req, res) => {
  const dryRun = req.query.dryRun === "true" || req.query.dryRun === "1";
  const result = await runDispatchCycle(dryRun);
  res.status(result.ok ? 200 : 500).json(result);
});

/**
 * Asks MDR's /responded. Returns false (and records the outcome) when the
 * carrier must not be called; lifts a stop that only MDR had put on when MDR
 * now says should_call=true. Never throws — see checkCarrierResponded.
 */
async function passesMdrCheck(request: any, dryRun: boolean, push: (r: Result) => void): Promise<boolean> {
  const id: string = request?.unique_id;
  const check = await checkCarrierResponded(id);
  if (check.error) {
    push({ outcome: "responded_check_failed", error: check.error });
    return false;
  }
  if (check.stopped) {
    if (!dryRun) {
      try {
        await RateConfirmationRequest.updateOne(
          { unique_id: id },
          { stop_call: true, stop_reason: check.reason ? `${MDR_STOP_PREFIX}: ${check.reason}` : MDR_STOP_PREFIX }
        );
      } catch (err) {
        console.error(`dispatch: failed to persist stop_call for ${id}:`, err);
      }
    }
    push({ outcome: "stopped_by_mdr", reason: check.reason });
    return false;
  }
  if (request?.stop_call && isMdrStop(request?.stop_reason) && !dryRun) {
    try {
      await RateConfirmationRequest.updateOne({ unique_id: id }, { stop_call: false, $unset: { stop_reason: 1 } });
      console.log(`dispatch: MDR says should_call again for ${id} — stop lifted`);
    } catch (err) {
      console.error(`dispatch: failed to lift MDR stop for ${id}:`, err);
    }
  }
  return true;
}

export async function processRequest(
  request: any,
  results: Result[],
  dryRun: boolean,
  budget: { remaining: number },
  opts: { fromWebhook?: boolean } = {}
) {
  const id: string = request?.unique_id;
  const push = (r: Result) => results.push({ uniqueId: id, ...r });

  // 1. Webhook path asks MDR up front; the cron asks only right before dialing (step 5).
  if (opts.fromWebhook) {
    if (!(await passesMdrCheck(request, dryRun, push))) return;
  }

  // 2. Attempt history.
  const attempts = await RateConfirmationCallAttempt.find({ uniqueId: id }).sort({ attemptNumber: 1 });
  const last = attempts[attempts.length - 1];
  const nextAttemptNumber = attempts.length + 1;
  const isCallback = Boolean(last?.callbackAt);
  const cap = MAX_CALL_ATTEMPTS;

  // Safety net: a final outcome already stops the request in the tool
  // handler. If that stop_call write failed, never dial again anyway.
  const finalAttempt = attempts.find((a: any) => FINAL_RESULTS.has(a?.callResult));
  if (finalAttempt) {
    if (!dryRun) {
      try {
        await RateConfirmationRequest.updateOne(
          { unique_id: id },
          { stop_call: true, stop_reason: `Final outcome on attempt ${finalAttempt.attemptNumber}: ${finalAttempt.callResult}` }
        );
      } catch (err) {
        console.error(`dispatch: failed to persist stop_call for ${id}:`, err);
      }
    }
    push({ outcome: "already_resolved", reason: finalAttempt.callResult ?? undefined });
    return;
  }

  const lastStartedMs = last?.startedAt ? new Date(last.startedAt).getTime() : 0;
  if (last?.status === "in_progress" && !last?.endedAt && last?.vapiCallId && Date.now() - lastStartedMs < 30 * 60_000) {
    // Previous call hasn't reported its end yet — never overlap two calls.
    // Bounded to 30 min (calls cap at 15) so a lost end-of-call-report
    // can't block this request forever.
    push({ outcome: "previous_call_in_progress", attemptNumber: last.attemptNumber });
    return;
  }
  if (nextAttemptNumber > cap) {
    if (!dryRun) {
      await RateConfirmationRequest.updateOne({ unique_id: id }, { stop_call: true, stop_reason: "Max call attempts reached" });
    }
    push({ outcome: "max_attempts_reached" });
    return;
  }

  // 3. Due time + window.
  const timezone = resolveTimezone(request);
  let scheduledFor: Date;
  try {
    scheduledFor = isCallback
      ? (last!.callbackAt as Date)
      : computeAttemptSchedule({
          attemptNumber: nextAttemptNumber,
          timezone,
          previousAttemptAt: last?.startedAt ?? last?.createdAt,
        });
  } catch (err) {
    push({ outcome: "cadence_computation_error", attemptNumber: nextAttemptNumber, error: (err as Error)?.message });
    return;
  }

  const now = new Date();
  if (scheduledFor.getTime() > now.getTime()) {
    push({ outcome: "not_due_yet", attemptNumber: nextAttemptNumber, dueAt: scheduledFor.toISOString(), isCallback });
    return;
  }
  const instantFirstCall = nextAttemptNumber === 1 && opts.fromWebhook === true;
  if (!instantFirstCall && !isCallback && !isWithinCallingWindow(timezone, now)) {
    push({ outcome: "outside_calling_window", timezone });
    return;
  }

  if (!env.vapiPhoneNumberId || !process.env.EVERLY_ASSISTANT_ID) {
    push({ outcome: "not_configured" });
    return;
  }
  const phone = toE164(request?.phone ?? request?.carrier?.phone);
  if (!phone) {
    push({ outcome: "no_valid_phone_number", phone: request?.phone ?? null });
    return;
  }

  // 4. Per-cycle dial cap — checked BEFORE asking MDR.
  if (budget.remaining <= 0) {
    push({ outcome: "deferred_dial_cap_reached", attemptNumber: nextAttemptNumber });
    return;
  }

  // 5. Fresh MDR /responded check right before dialing (cron path).
  if (!opts.fromWebhook) {
    if (!(await passesMdrCheck(request, dryRun, push))) return;
  }
  budget.remaining -= 1;

  if (dryRun) {
    push({ outcome: "would_dial", attemptNumber: nextAttemptNumber, scheduledFor: scheduledFor.toISOString(), isCallback });
    return;
  }

  // 6. Claim the attempt slot, then dial.
  let attempt;
  try {
    attempt = await RateConfirmationCallAttempt.create({
      uniqueId: id,
      attemptNumber: nextAttemptNumber,
      scheduledFor,
      isCallback,
      status: "in_progress",
      startedAt: now,
      timezone,
      phoneDialed: phone,
    });
  } catch (err: any) {
    if (err?.code === 11000) {
      push({ outcome: "attempt_slot_already_claimed" });
      return;
    }
    push({ outcome: "error", error: err?.message });
    return;
  }

  try {
    const payload = request.toObject();
    const variableValues = buildCallVariables(payload, timezone, {
      attemptNumber: nextAttemptNumber,
      isFinalAttempt: nextAttemptNumber >= cap,
      callback: isCallback ? { reason: last?.callbackReason } : null,
    });
    const call = await createOutboundCall({
      assistantId: process.env.EVERLY_ASSISTANT_ID as string,
      phoneNumberId: env.vapiPhoneNumberId,
      customerNumber: phone,
      variableValues,
      firstMessage: FIRST_MESSAGE,
      voicemailMessage: buildVoicemailMessage(payload),
    });
    attempt.vapiCallId = call.id;
    // Live Call Control URL — lets the server hang up an IVR dead end silently.
    attempt.controlUrl = call.monitor?.controlUrl ?? undefined;
    await attempt.save();
    push({ outcome: "dialed", attemptNumber: nextAttemptNumber, vapiCallId: call.id, isCallback });
  } catch (err) {
    console.error(`dispatch: failed to place Vapi call for request ${id}:`, err);
    attempt.status = "failed";
    attempt.endedAt = new Date();
    try {
      await attempt.save();
    } catch (saveErr) {
      console.error(`dispatch: also failed to mark attempt ${attempt.id} failed:`, saveErr);
    }
    push({ outcome: "dial_failed", attemptNumber: nextAttemptNumber, error: (err as Error)?.message });
  }
}
