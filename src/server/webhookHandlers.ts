/**
 * Handles Vapi's two server message types (same structure as Agent 4):
 *  - "tool-calls": the agent invoked a function tool mid-call
 *  - "end-of-call-report": the call ended — store artifacts, then report the
 *    attempt to MDR's API 3 /call-result (once per attempt)
 *
 * Context (request, attempt) is never taken from the LLM — it's resolved
 * from message.call.id → RateConfirmationCallAttempt.vapiCallId.
 *
 * Tools (flow from MDR's Everly call transcripts, 2026-12-03):
 *   resend_rate_confirmation_email → MDR API 2
 *   mark_shipment_accepted / log_decline / log_wrong_contact → final, stop calling
 *   log_follow_up → FOLLOW_UP_REQUIRED, normal retry schedule
 *   schedule_callback → FOLLOW_UP_REQUIRED, next call at the carrier's time
 *   reportIvrStep / reportIvrFailure → phone menu handling, copied from Agent 3
 *
 * Outcome tools end the call through closeWith(): the server speaks MDR's
 * closing line and hangs up via Vapi Live Call Control, so Everly says nothing
 * herself (the model skipped or doubled the closing on live test calls).
 */
import type { HydratedDocument } from "mongoose";
import { RateConfirmationCallAttempt, RateConfirmationRequest } from "../db/models/index.js";
import { isDuplicateCallId, resendRateConfirmationEmail, submitCallResult } from "../mdr/api.js";
import { applyCallOutcome, buildCallSummary, mapToMdrCallStatus } from "./callOutcome.js";
import { spokenEmail } from "./callVariables.js";
import { endCallSilently, sayAndEndCall } from "../vapi/callControl.js";
import { IVR_FAILURE_REASONS } from "../assistant/tools.js";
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
    case "log_follow_up":
      return logFollowUp(params, ctx);
    case "schedule_callback":
      return scheduleCallback(params, ctx);
    case "reportIvrStep":
      return reportIvrStep(params, ctx);
    case "reportIvrFailure":
      return reportIvrFailure(params, ctx);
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

// Accepted / declined / wrong contact can't be overwritten by a softer outcome later in the call.
const FINAL_RESULTS = new Set(["accepted", "declined", "wrong_contact"]);
const alreadyFinal = (attempt: any) =>
  FINAL_RESULTS.has(attempt?.callResult)
    ? { ok: false, error: "already_recorded", message: `The outcome (${attempt.callResult}) is already recorded for this call. Just close the call.` }
    : null;

/**
 * Outcome recorded → the closing line. Our server speaks it word for word and
 * ends the call (Live Call Control), so the model can't skip it. Without a
 * control URL the model is told to say it and call endCall itself.
 */
async function closeWith(attempt: any, line: string): Promise<Record<string, unknown>> {
  if (attempt?.controlUrl && (await sayAndEndCall(attempt.controlUrl, `${line} Have a great day.`))) {
    return { ok: true, instruction: "Recorded. The system is saying the closing line and ending the call — say nothing and call no tool." };
  }
  return {
    ok: true,
    instruction: `Recorded. Now say this closing line: "${line}" Then call endCall. Don't say goodbye; the system does.`,
  };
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
    const to = attempt.emailResentTo ?? null;
    return { ok: true, alreadyResentThisCall: true, sentTo: to, sentToSpoken: to ? spokenEmail(to) : null };
  }
  try {
    const { sentTo } = await resendRateConfirmationEmail(attempt.uniqueId);
    attempt.emailResentAt = new Date();
    attempt.emailResentTo = sentTo ?? undefined;
    attempt.emailResendError = undefined;
    await attempt.save();
    return { ok: true, sentTo, sentToSpoken: sentTo ? spokenEmail(sentTo) : null };
  } catch (err) {
    attempt.emailResendError = (err as Error)?.message;
    await attempt.save();
    console.error(`resend-email failed for ${attempt.uniqueId}:`, err);
    return {
      ok: false,
      error: "resend_failed",
      message:
        "MDR could not resend the email. You may try once more. If it fails again, never say it was sent: tell the " +
        "carrier you couldn't resend it just now and MDR's team will make sure they get it, then CARRY ON with the call " +
        "(ask whether they're able to take this shipment). Never end the call because of this.",
    };
  }
}

async function markAccepted(params: any, ctx: Ctx) {
  if (params?.confirmedByCarrier !== true) {
    return needsConfirmation("So you'll take this shipment and confirm it in your TMS system?", "mark_shipment_accepted");
  }
  ctx.attempt.callResult = "accepted";
  ctx.attempt.outcomeNote = str(params?.note) || undefined;
  await ctx.attempt.save();
  await stopRequest(ctx, "Carrier accepted the shipment");
  return closeWith(ctx.attempt, "Perfect, thank you. Once it's confirmed in your TMS system, dispatch can be finalized.");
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
  return closeWith(ctx.attempt, "Got it. I'll let the broker know so they can assign another carrier. Thanks for your time.");
}

async function logWrongContact(params: any, ctx: Ctx) {
  ctx.attempt.callResult = "wrong_contact";
  ctx.attempt.outcomeNote = str(params?.note) || undefined;
  await ctx.attempt.save();
  await stopRequest(ctx, "Wrong contact");
  return closeWith(ctx.attempt, "Thank you, I'll update our records. Sorry to bother you.");
}

async function logFollowUp(params: any, { attempt }: Ctx) {
  const final = alreadyFinal(attempt);
  if (final) return final;
  attempt.callResult = "follow_up";
  attempt.outcomeNote = str(params?.note) || undefined;
  await attempt.save();
  return closeWith(
    attempt,
    "No problem, I'll note that. When you're ready, you can confirm it in your TMS system with the link in the email. Thanks for your time."
  );
}

async function scheduleCallback(params: any, { attempt }: Ctx) {
  const final = alreadyFinal(attempt);
  if (final) return final;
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
  return {
    ...(await closeWith(attempt, "Got it, we'll call you back then. Thanks for your time.")),
    callbackAt: when.toISOString(),
  };
}

// ---------- phone menus (IVR), same rules as Agent 3 ----------

const IVR_MAX_DEPTH = 4;
const IVR_MAX_PRESSES = 6;
// A first-menu failure earlier than this (since dialing) is premature: the
// greeting / extension notice comes before any option is read out (Agent 3,
// call 01a1a7f4).
const IVR_MIN_SECONDS_BEFORE_FAILURE = 25;
// Everly's own introduction is the proof that a person came on after the menu.
const INTRO_SPOKEN = /AI:[^\n]*this is Everly/i;

type IvrStep = {
  level: number;
  menu_options: string[];
  key_pressed: string;
  option_selected: string | null;
  confidence: number | null;
  /** ms timestamp of the report (live reports only). */
  at?: number;
};

// Reports this close together are pieces of the same menu, not new key
// presses: on the 2026-12-04 local IVR test the model reported every chunk of
// a menu it heard (keys it never pressed), the server counted each as a new
// level and stopped one menu short of the dispatcher.
const IVR_SAME_MENU_MS = 8_000;

const normalizeMenu = (options: string[]) => options.map((o) => o.toLowerCase().replace(/\s+/g, " ").trim()).sort().join("|");

async function reportIvrStep(params: any, { attempt }: Ctx) {
  const steps: IvrStep[] = [...((attempt.ivrSteps ?? []) as IvrStep[])];
  const options = Array.isArray(params?.menu_options) ? (params.menu_options as unknown[]).map(String) : [];
  const now = Date.now();
  // A report right after the previous one is the same menu (read in pieces):
  // replace that step instead of counting a new level.
  const last = steps[steps.length - 1];
  if (last && typeof last.at === "number" && now - last.at < IVR_SAME_MENU_MS) steps.pop();
  const menuKey = normalizeMenu(options);
  const seen = steps.filter((st) => normalizeMenu(st.menu_options ?? []) === menuKey).length;
  steps.push({
    // Our own count, not the model's: its level numbers drift with phantom reports.
    level: steps.length + 1,
    menu_options: options,
    key_pressed: str(params?.key_pressed),
    option_selected: typeof params?.option_selected === "string" ? params.option_selected : null,
    confidence: typeof params?.confidence === "number" ? params.confidence : null,
    at: now,
  });
  attempt.ivrSteps = steps;
  await attempt.save();
  if (seen >= 2) return { ok: false, stop: true, instruction: "This same menu has now repeated three times — stop. Call reportIvrFailure with IVR_LOOP." };
  if (steps.length >= IVR_MAX_PRESSES || steps[steps.length - 1].level > IVR_MAX_DEPTH) {
    return { ok: false, stop: true, instruction: "Navigation limit reached — stop. Call reportIvrFailure with IVR_DEAD_END." };
  }
  // No cue to introduce herself here: on the same test this line made her give
  // the introduction to a menu. The prompt covers when a person comes on.
  return { ok: true, instruction: "Noted. Say nothing and keep listening for the next menu or a person." };
}

async function reportIvrFailure(params: any, { attempt }: Ctx) {
  const reason = str(params?.reason);
  const startedMs = attempt.startedAt ? new Date(attempt.startedAt).getTime() : NaN;
  const elapsed = Number.isFinite(startedMs) ? (Date.now() - startedMs) / 1000 : Infinity;
  if (
    (reason === "IVR_NO_MATCH" || reason === "IVR_DEAD_END") &&
    (attempt.ivrSteps ?? []).length === 0 &&
    elapsed < IVR_MIN_SECONDS_BEFORE_FAILURE
  ) {
    console.warn(`reportIvrFailure: ${attempt.vapiCallId} ${reason} after ${elapsed.toFixed(0)}s with no options heard — refused, keep listening`);
    return {
      ok: false,
      instruction:
        "Not yet — the menu has not finished and its options may still be coming (the greeting or an extension notice " +
        "is not the menu). Say nothing, keep listening until the options (\"press 1 …\") have been read, and only then, " +
        "if none fits, call reportIvrFailure again.",
    };
  }
  attempt.ivrFailureReason = (IVR_FAILURE_REASONS as readonly string[]).includes(reason) ? reason : "IVR_DEAD_END";
  if (!FINAL_RESULTS.has(attempt.callResult)) attempt.callResult = "ivr_failed";
  await attempt.save();
  if (attempt.controlUrl) {
    await endCallSilently(attempt.controlUrl);
    return { ok: true, instruction: "Recorded. The call is ending — say nothing." };
  }
  return { ok: true, instruction: "Recorded. Say nothing and call endCall now." };
}

/**
 * Keys pressed with Vapi's built-in dtmf tool never reach our webhook; read
 * them (and the menu text just before each one) from the end-of-call message
 * log — authoritative, unlike reportIvrStep, which the model sometimes skips.
 */
function deriveIvrStepsFromMessages(messages: Array<Record<string, any>> | undefined): IvrStep[] {
  const steps: IvrStep[] = [];
  let lastHeard = "";
  for (const m of messages ?? []) {
    if (m?.role === "user" && typeof m?.message === "string") lastHeard = m.message.trim();
    for (const t of m?.toolCalls ?? []) {
      if (t?.function?.name !== "dtmf") continue;
      let keys = "";
      try {
        const a = typeof t.function.arguments === "string" ? JSON.parse(t.function.arguments) : t.function.arguments;
        keys = String(a?.keys ?? "");
      } catch {
        /* unreadable arguments: keep empty */
      }
      steps.push({
        level: steps.length + 1,
        menu_options: lastHeard ? [lastHeard.slice(0, 300)] : [],
        key_pressed: keys,
        option_selected: null,
        confidence: null,
      });
    }
  }
  return steps;
}

function applyIvrFromReport(attempt: any, message: any) {
  const derived = deriveIvrStepsFromMessages(message?.artifact?.messages);
  if (derived.length > 0) {
    const reported = (attempt.ivrSteps ?? []) as IvrStep[];
    attempt.ivrSteps = derived.map((d, i) => {
      const r = reported[i];
      const same = r && r.key_pressed === d.key_pressed;
      return {
        level: i + 1,
        menu_options: same && r.menu_options?.length ? r.menu_options : d.menu_options,
        key_pressed: d.key_pressed,
        option_selected: same ? r.option_selected : null,
        confidence: same ? r.confidence : null,
      };
    });
  }
  // A menu was navigated but no person ever came on (hold messages, then the
  // line dropped): treat as an IVR failure, not a dropped conversation.
  const transcript: string = message?.artifact?.transcript ?? message?.transcript ?? "";
  if (
    (attempt.ivrSteps ?? []).length > 0 &&
    !attempt.ivrFailureReason &&
    message?.endedReason !== "voicemail" &&
    !INTRO_SPOKEN.test(transcript)
  ) {
    attempt.ivrFailureReason = "IVR_NO_ANSWER";
    console.warn(`end-of-call-report: ${message?.call?.id} menu navigated but no person came on — IVR_NO_ANSWER`);
  }
  if (attempt.ivrFailureReason && !FINAL_RESULTS.has(attempt.callResult) && attempt.callResult !== "callback" && attempt.callResult !== "follow_up") {
    attempt.callResult = "ivr_failed";
  }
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
  applyIvrFromReport(attempt, message);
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
        // MDR: NO_ANSWER is reported with 0 seconds.
        call_duration_seconds: callStatus === "NO_ANSWER" && attempt.status === "no_answer" ? 0 : attempt.durationSeconds ?? 0,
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
        ivr_failure_reason: attempt.ivrFailureReason,
        ivr_keys_pressed: attempt.ivrSteps?.length ? attempt.ivrSteps.map((st: any) => st.key_pressed).join(", ") : undefined,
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
