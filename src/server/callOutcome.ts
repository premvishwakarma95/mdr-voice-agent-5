/**
 * Classifies Vapi's endedReason into attempt.status, applies the end-of-call
 * artifacts, and maps the outcome onto MDR's Agent 5 call_status vocabulary.
 * Same allowlist approach as Agent 4: unrecognized endedReasons default to
 * "failed" and are logged, never silently treated as completed.
 *
 * Unlike Agent 4, MDR asks for a call-result after EVERY call attempt, so
 * mapToMdrCallStatus always returns a status — one of the five in MDR's Rate
 * Confirmation Alert guide (2026-12-07): CALL_ANSWERED, WRONG_CONTACT,
 * NO_ANSWER, LEFT_VOICEMAIL, CALL_DROPPED.
 */
import type { HydratedDocument } from "mongoose";
import type { MdrCallStatus } from "../mdr/api.js";

const VOICEMAIL_REASONS = new Set(["voicemail"]);

const NO_ANSWER_REASONS = new Set([
  "customer-did-not-answer",
  "customer-busy",
  "twilio-reported-customer-misdialed",
  "call.ringing.sip-inbound-caller-hungup-before-call-connect",
  // The phone rang but was never answered and the carrier's network then
  // rejected the call (seen on the 2026-12-04 local test to an Indian mobile:
  // ~48 s of ringing, then this reason). It never connected, so it is a no
  // answer, not a dropped call. A truly invalid number lands here too.
  "twilio-failed-to-connect-call",
]);

const NORMAL_COMPLETION_REASONS = new Set([
  "assistant-ended-call",
  "assistant-ended-call-with-hangup-task",
  "assistant-ended-call-after-message-spoken",
  "assistant-said-end-call-phrase",
  "assistant-forwarded-call",
  "customer-ended-call",
  "exceeded-max-duration",
  "manually-canceled",
  "silence-timed-out",
  "call.in-progress.twilio-completed-call",
  "call.in-progress.sip-completed-call",
  "vonage-completed",
]);

export type CallStatus = "completed" | "voicemail" | "no_answer" | "failed";

export function classifyCallStatus(endedReason: string | undefined): CallStatus {
  if (!endedReason) return "completed";
  if (VOICEMAIL_REASONS.has(endedReason)) return "voicemail";
  if (NO_ANSWER_REASONS.has(endedReason)) return "no_answer";
  if (NORMAL_COMPLETION_REASONS.has(endedReason)) return "completed";
  console.warn(`Unrecognized Vapi endedReason "${endedReason}" — defaulting to status "failed". Consider adding it to src/server/callOutcome.ts.`);
  return "failed";
}

/** Real conversation seconds from Vapi's own timestamps; 0 if never connected. */
function computeDurationSeconds(startedAt?: string, endedAt?: string): number {
  if (!startedAt || !endedAt) return 0;
  const start = new Date(startedAt).getTime();
  const end = new Date(endedAt).getTime();
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return 0;
  return Math.round((end - start) / 1000);
}

export function applyCallOutcome(
  attempt: HydratedDocument<any>,
  data: {
    endedReason?: string;
    transcript?: string;
    recordingUrl?: string;
    summary?: string;
    vapiStartedAt?: string;
    vapiEndedAt?: string;
  }
) {
  attempt.transcript = data?.transcript;
  attempt.recordingUrl = data?.recordingUrl;
  attempt.summary = data?.summary;
  attempt.endedReason = data?.endedReason;
  attempt.endedAt = new Date();
  attempt.durationSeconds = computeDurationSeconds(data?.vapiStartedAt, data?.vapiEndedAt);

  if (attempt.status === "in_progress") {
    attempt.status = classifyCallStatus(data?.endedReason);
  }

  // A tool call sets callResult mid-call. If none fired, record that explicitly.
  if (!attempt.callResult) {
    if (attempt.status === "voicemail") attempt.callResult = "voicemail";
    // The alert was spoken but the carrier hung up before Everly could call
    // alert_delivered: they still heard it, so it counts as answered (MDR:
    // "Carrier picked up and heard the alert (whatever they said)").
    else if (attempt.status === "completed" && alertSpoken(data?.transcript)) attempt.callResult = "answered";
    else if (attempt.status === "completed") attempt.callResult = "connected";
  }
}

/**
 * True when Everly finished the alert on this call. Every alert ends with
 * "…and it isn't confirmed yet. If you've already confirmed it, please ignore
 * this call." (callVariables.ts alertMessage); the first half is enough, so a
 * hang-up during the last sentence still counts.
 */
export function alertSpoken(transcript: string | undefined): boolean {
  return /^AI:[^\n]*(isn't|is not) confirmed yet/im.test(transcript ?? "");
}

/** Results that end outreach for this request: MDR stops calling on these too. */
export const STOPPING_RESULTS = new Set(["answered", "wrong_contact"]);

/**
 * Our outcome → MDR call_status:
 *   answered (alert heard, whatever they said) → CALL_ANSWERED,
 *   wrong_contact → WRONG_CONTACT, no answer → NO_ANSWER,
 *   voicemail → LEFT_VOICEMAIL,
 *   stuck in a phone menu (ivr_failed) → NO_ANSWER (MDR has no IVR status;
 *   the summary says it was a phone menu).
 *   Connected but the alert wasn't finished, or a failed call → CALL_DROPPED.
 */
export function mapToMdrCallStatus(attempt: HydratedDocument<any>): MdrCallStatus {
  switch (attempt?.callResult) {
    case "answered":
      return "CALL_ANSWERED";
    case "wrong_contact":
      return "WRONG_CONTACT";
    case "ivr_failed":
      return "NO_ANSWER";
  }
  if (attempt?.status === "no_answer") return "NO_ANSWER";
  if (attempt?.status === "voicemail") return "LEFT_VOICEMAIL";
  return "CALL_DROPPED";
}

const IVR_REASON_TEXT: Record<string, string> = {
  IVR_NO_MATCH: "no option on the menu fit a call about a shipment",
  IVR_DEAD_END: "the menu led to a dead end",
  IVR_LOOP: "the menu kept repeating",
  IVR_NO_ANSWER: "no person came on the line after the menu",
};

function ivrSummary(attempt: HydratedDocument<any>): string {
  const steps = (attempt?.ivrSteps ?? []) as Array<{ key_pressed?: string }>;
  const why = IVR_REASON_TEXT[attempt?.ivrFailureReason ?? ""] ?? "no suitable option was found";
  const path = steps.length
    ? `Pressed ${steps.map((st) => st.key_pressed).join(", ")} through ${steps.length} menu level${steps.length === 1 ? "" : "s"}`
    : "No key was pressed";
  return `Reached an automated phone menu, not a person. ${path}, but ${why}, so the call was ended. Nothing was discussed with the carrier.`;
}

/**
 * call_summary for MDR's call-result. For calls where Everly spoke with
 * someone, Vapi's AI summary (analysisPlan.summaryPlan in create.ts, written
 * in MDR's style: "Alert given." plus what the carrier said or asked, or what
 * was said before a drop) is used when present; the fixed text below is the
 * fallback. No-answer / voicemail / phone-menu calls always
 * use the fixed text.
 */
// Recorded notices played by the carrier's phone, not the carrier speaking.
const RECORDED_NOTICE =
  /\b(call|conversation)\b[^.?!]*\b(being|be|is)\b[^.?!]*\b(recorded|monitored)\b|\brecording\b/i;

/**
 * True when the carrier said anything besides a recorded notice. On the
 * 2026-12-04 local test the carrier hung up during the introduction and the
 * AI summary invented "Carrier confirmed identity" from the notice alone.
 */

export function carrierSpoke(transcript: string | undefined): boolean {
  return (transcript ?? "")
    .split("\n")
    .filter((line) => /^User:/i.test(line))
    .flatMap((line) => line.replace(/^User:\s*/i, "").split(/(?<=[.?!])\s+/))
    .some((sentence) => /\w/.test(sentence) && !RECORDED_NOTICE.test(sentence));
}

export function buildCallSummary(attempt: HydratedDocument<any>): string {
  const status = mapToMdrCallStatus(attempt);
  const ai = typeof attempt?.summary === "string" ? attempt.summary.trim() : "";
  const spoke = attempt?.status === "completed" && attempt?.callResult !== "ivr_failed";
  // Outcome-tool calls always involved a real reply; otherwise check the transcript.
  const heardCarrier = STOPPING_RESULTS.has(String(attempt?.callResult ?? "")) || carrierSpoke(attempt?.transcript);
  if (ai && spoke && heardCarrier && status !== "NO_ANSWER" && status !== "LEFT_VOICEMAIL") return ai;

  const note = attempt?.outcomeNote ? ` Carrier said: "${attempt.outcomeNote}".` : "";
  switch (status) {
    case "CALL_ANSWERED":
      return attempt?.outcomeNote ? `Alert given.${note}` : "Alert given.";
    case "WRONG_CONTACT":
      return attempt?.outcomeNote ? `Number reached ${attempt.outcomeNote}, not the carrier.` : "Wrong person or number.";
    case "NO_ANSWER":
      return attempt?.callResult === "ivr_failed" ? ivrSummary(attempt) : "No answer.";
    case "LEFT_VOICEMAIL":
      return "Left the alert as a voicemail.";
    case "CALL_DROPPED":
    default:
      if (attempt?.status === "failed") return `Call failed (${attempt?.endedReason ?? "unknown reason"}).`;
      return carrierSpoke(attempt?.transcript)
        ? "Call connected but ended before the alert was given."
        : "The call was answered but the carrier hung up before responding.";
  }
}
