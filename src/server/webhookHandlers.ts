/**
 * Handles Vapi's two server message types (same structure as Agent 4):
 *  - "tool-calls": the agent invoked a function tool mid-call
 *  - "end-of-call-report": the call ended — store artifacts, then report the
 *    attempt to MDR's API 3 /call-result (once per attempt)
 *
 * Context (request, attempt) is never taken from the LLM — it's resolved
 * from message.call.id → RateConfirmationCallAttempt.vapiCallId.
 *
 * Tools (the exact set may change once the client's transcript arrives):
 *   resend_rate_confirmation_email → MDR API 2
 *   mark_shipment_accepted / log_decline / log_wrong_contact → final, stop calling
 *   schedule_callback → FOLLOW_UP_REQUIRED, next call at the carrier's time
 */
import type { HydratedDocument } from "mongoose";
import { RateConfirmationCallAttempt, RateConfirmationRequest } from "../db/models/index.js";
import { isDuplicateCallId, resendRateConfirmationEmail, submitCallResult } from "../mdr/api.js";
import { applyCallOutcome, buildCallSummary, mapToMdrCallStatus } from "./callOutcome.js";
import { MAX_CALL_ATTEMPTS } from "./cadence.js";
import { isValidTimezone, wallClockToUtc } from "./callingWindow.js";
import { getCallPrice } from "../twilio/calls.js";
import { buildPlayableRecordingUrl } from "./recordings.js";

type ToolCall = { id: string; name: string; parameters: Record<string, any> };
type Ctx = { attempt: HydratedDocument<any>; request: HydratedDocument<any> | null };

export async function handleToolCalls(toolCallList: ToolCall[], vapiCallId: string) {
  const attempt = vapiCallId ? await RateConfirmationCallAttempt.findOne({ vapiCallId }) : null;
  if (!attempt) {
    console.warn(`tool-calls: no attempt for vapiCallId ${vapiCallId}`);
    return toolCallList.map((call) => ({
      toolCallId: call?.id,
      name: call?.name,
      result: JSON.stringify({ ok: false, error: "Unknown call — no matching call attempt" }),
    }));
  }
  const request = await RateConfirmationRequest.findOne({ unique_id: attempt.uniqueId });
  const ctx: Ctx = { attempt, request };

  const results = [];
  for (const call of toolCallList) {
    try {
      const result = await dispatchTool(call?.name, call?.parameters ?? {}, ctx);
      results.push({ toolCallId: call?.id, name: call?.name, result: JSON.stringify(result) });
    } catch (err) {
      console.error(`tool ${call?.name} failed for vapiCallId ${vapiCallId}:`, err);
      results.push({
        toolCallId: call?.id,
        name: call?.name,
        result: JSON.stringify({ ok: false, error: (err as Error)?.message ?? String(err) }),
      });
    }
  }
  return results;
}

async function dispatchTool(name: string, params: Record<string, any>, ctx: Ctx) {
  switch (name) {
    case "resend_rate_confirmation_email":
      return resendEmail(ctx);
    case "mark_shipment_accepted":
      return markAccepted(params, ctx);
    case "log_decline":
      return logDecline(params, ctx);
    case "log_wrong_contact":
      return logWrongContact(params, ctx);
    case "schedule_callback":
      return scheduleCallback(params, ctx);
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

// ---------- helpers ----------

function str(value: unknown): string {
  return typeof value === "string" ? value.trim() : value === undefined || value === null ? "" : String(value).trim();
}

async function stopRequest(ctx: Ctx, reason: string) {
  try {
    await RateConfirmationRequest.updateOne({ unique_id: ctx.attempt.uniqueId }, { stop_call: true, stop_reason: reason });
  } catch (err) {
    console.error(`failed to set stop_call for request ${ctx.attempt.uniqueId}:`, err);
  }
}

const needsConfirmation = (question: string, tool: string) => ({
  ok: false,
  error: "needs_confirmation",
  instruction:
    `Nothing was recorded. Ask the carrier in plain words first, e.g. "${question}" Only call ${tool} again ` +
    "with confirmedByCarrier true after they clearly say yes.",
});

// ---------- tools ----------

async function resendEmail({ attempt }: Ctx) {
  // Once per call is enough — a second request just repeats where it went.
  if (attempt.emailResentAt) {
    return { ok: true, alreadyResentThisCall: true, sentTo: attempt.emailResentTo ?? null };
  }
  try {
    const { sentTo } = await resendRateConfirmationEmail(attempt.uniqueId);
    attempt.emailResentAt = new Date();
    attempt.emailResentTo = sentTo ?? undefined;
    attempt.emailResendError = undefined;
    await attempt.save();
    return { ok: true, sentTo };
  } catch (err) {
    attempt.emailResendError = (err as Error)?.message;
    await attempt.save();
    console.error(`resend-email failed for ${attempt.uniqueId}:`, err);
    return {
      ok: false,
      error: "resend_failed",
      message:
        "MDR could not resend the email. You may try once more. If it fails again, tell the carrier there was a " +
        "system issue and MDR's team will resend it shortly — never say it was sent.",
    };
  }
}

async function markAccepted(params: any, ctx: Ctx) {
  if (params?.confirmedByCarrier !== true) {
    return needsConfirmation("Just to confirm, you're accepting this shipment and will sign the rate confirmation?", "mark_shipment_accepted");
  }
  ctx.attempt.callResult = "accepted";
  ctx.attempt.outcomeNote = str(params?.note) || undefined;
  await ctx.attempt.save();
  await stopRequest(ctx, "Carrier accepted the shipment");
  return { ok: true };
}

async function logDecline(params: any, ctx: Ctx) {
  // A decline is permanent (stop_call + SHIPMENT_DECLINED, MDR emails the
  // broker), so it needs an explicit yes to a confirmation question.
  if (params?.confirmedByCarrier !== true) {
    return needsConfirmation("Just to confirm, you're declining this shipment?", "log_decline");
  }
  ctx.attempt.callResult = "declined";
  ctx.attempt.declineReason = str(params?.reason) || "other";
  ctx.attempt.outcomeNote = str(params?.note) || undefined;
  await ctx.attempt.save();
  await stopRequest(ctx, `Declined: ${ctx.attempt.declineReason}`);
  return { ok: true };
}

async function logWrongContact(params: any, ctx: Ctx) {
  ctx.attempt.callResult = "wrong_contact";
  ctx.attempt.outcomeNote = str(params?.note) || undefined;
  await ctx.attempt.save();
  await stopRequest(ctx, "Wrong contact");
  return { ok: true };
}

async function scheduleCallback(params: any, { attempt }: Ctx) {
  // Interpreted as wall-clock time in the zone this attempt used — never any
  // offset the LLM embedded (same rule as Agents 2 and 4).
  const raw = str(params?.callbackDateTime);
  let when: Date;
  try {
    when = isValidTimezone(attempt.timezone) ? wallClockToUtc(raw, attempt.timezone) : new Date(raw);
  } catch (err) {
    throw new Error(`Invalid callbackDateTime ${JSON.stringify(raw)}: ${(err as Error)?.message}`);
  }
  if (Number.isNaN(when.getTime())) throw new Error(`Invalid callbackDateTime ${JSON.stringify(raw)}`);

  const now = Date.now();
  if (when.getTime() < now - 5 * 60_000) {
    return { ok: false, error: "callback_time_in_past", message: "That time has already passed — re-check against currentTime and ask again." };
  }
  if (when.getTime() > now + 14 * 24 * 60 * 60_000) {
    return { ok: false, error: "callback_too_far", message: "Callbacks can be at most 14 days out — ask for an earlier time." };
  }

  attempt.callResult = "callback";
  attempt.callbackAt = when;
  attempt.callbackReason = str(params?.reason) || undefined;
  await attempt.save();
  return { ok: true, callbackAt: when.toISOString() };
}

// ---------- end of call ----------

export async function handleEndOfCallReport(message: any) {
  const vapiCallId = message?.call?.id;
  const attempt = vapiCallId ? await RateConfirmationCallAttempt.findOne({ vapiCallId }) : null;
  if (!attempt) {
    console.warn(`end-of-call-report: no attempt for vapiCallId ${vapiCallId} — ignoring`);
    return;
  }

  // Store the same playable link we send MDR (signed /recordings proxy), not
  // Vapi's private R2 path — that one is kept separately for debugging only.
  const rawRecordingUrl: string | undefined = message?.artifact?.recording?.stereoUrl ?? message?.artifact?.recordingUrl;
  attempt.rawRecordingUrl = rawRecordingUrl;
  applyCallOutcome(attempt, {
    endedReason: message?.endedReason,
    transcript: message?.artifact?.transcript,
    recordingUrl: rawRecordingUrl ? buildPlayableRecordingUrl(vapiCallId) : undefined,
    summary: message?.summary ?? message?.analysis?.summary,
    vapiStartedAt: message?.startedAt,
    vapiEndedAt: message?.endedAt,
  });
  attempt.vapiCost = typeof message?.cost === "number" ? message.cost : undefined;

  const callSid = message?.call?.transport?.callSid;
  if (callSid) {
    attempt.twilioCallSid = callSid;
    try {
      attempt.twilioCost = (await getCallPrice(callSid)) ?? undefined;
    } catch (err) {
      console.error(`end-of-call-report: Twilio price lookup failed for ${callSid}:`, err);
    }
  }
  await attempt.save();

  // MDR API 3 — once per attempt (a retried webhook must not double-report).
  if (!attempt.mdrResultSubmittedAt) {
    const callStatus = mapToMdrCallStatus(attempt);
    // recording_url is max 255 chars on MDR's side.
    const recordingUrl = attempt.recordingUrl && attempt.recordingUrl.length <= 255 ? attempt.recordingUrl : undefined;
    try {
      await submitCallResult(attempt.uniqueId, {
        call_id: vapiCallId,
        call_status: callStatus,
        call_attempt: attempt.attemptNumber,
        call_duration_seconds: attempt.durationSeconds ?? 0,
        call_summary: buildCallSummary(attempt),
        recording_url: recordingUrl,
        called_at: message?.startedAt ?? attempt.startedAt?.toISOString(),
        // Extra fields — MDR stores any others as they are.
        ended_at: message?.endedAt,
        transcript: attempt.transcript,
        provider: "vapi",
        call_result: attempt.callResult,
        ended_reason: attempt.endedReason,
        callback_at: attempt.callbackAt?.toISOString(),
        email_resent: attempt.emailResentAt ? true : undefined,
        vapi_cost: attempt.vapiCost,
        twilio_cost: attempt.twilioCost,
        total_cost:
          typeof attempt.vapiCost === "number" && typeof attempt.twilioCost === "number" ? attempt.vapiCost + attempt.twilioCost : undefined,
      });
      attempt.mdrResultStatus = callStatus;
      attempt.mdrResultSubmittedAt = new Date();
      attempt.mdrResultError = undefined;
      console.log(`end-of-call-report: reported ${callStatus} to MDR for request ${attempt.uniqueId}`);
    } catch (err) {
      if (isDuplicateCallId(err)) {
        // MDR already has this call_id — an earlier report got through.
        attempt.mdrResultStatus = callStatus;
        attempt.mdrResultSubmittedAt = new Date();
        attempt.mdrResultError = undefined;
        console.log(`end-of-call-report: MDR already had call ${vapiCallId} for request ${attempt.uniqueId}`);
      } else {
        attempt.mdrResultError = (err as Error)?.message;
        console.error(`end-of-call-report: MDR call-result failed for request ${attempt.uniqueId}:`, err);
      }
    }
    await attempt.save();
  }

  if (attempt.attemptNumber >= MAX_CALL_ATTEMPTS) {
    await stopRequest({ attempt, request: null }, "Max call attempts reached");
  }
}
