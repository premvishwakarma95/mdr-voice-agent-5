/**
 * Classifies Vapi's endedReason into attempt.status, applies the end-of-call
 * artifacts, and maps the outcome onto MDR's Agent 5 call_status vocabulary.
 * Same allowlist approach as Agent 4: unrecognized endedReasons default to
 * "failed" and are logged, never silently treated as completed.
 *
 * Unlike Agent 4, MDR asks for a call-result after EVERY call attempt, so
 * mapToMdrCallStatus always returns a status.
 */
import type { HydratedDocument } from "mongoose";
import type { MdrCallStatus } from "../mdr/api.js";

const VOICEMAIL_REASONS = new Set(["voicemail"]);

const NO_ANSWER_REASONS = new Set([
  "customer-did-not-answer",
  "customer-busy",
  "twilio-reported-customer-misdialed",
  "call.ringing.sip-inbound-caller-hungup-before-call-connect",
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
    else if (attempt.status === "completed") attempt.callResult = "connected";
  }
}

/**
 * Our outcome → MDR call_status:
 *   accepted → SHIPMENT_ACCEPTED, declined → SHIPMENT_DECLINED,
 *   wrong_contact → WRONG_CONTACT, callback → FOLLOW_UP_REQUIRED,
 *   no answer → NO_ANSWER, voicemail → LEFT_VOICEMAIL.
 *   Spoke but no outcome tool: FOLLOW_UP_REQUIRED if the email was resent
 *   (a real conversation happened), else CALL_DROPPED. A failed call → CALL_DROPPED.
 */
export function mapToMdrCallStatus(attempt: HydratedDocument<any>): MdrCallStatus {
  switch (attempt?.callResult) {
    case "accepted":
      return "SHIPMENT_ACCEPTED";
    case "declined":
      return "SHIPMENT_DECLINED";
    case "wrong_contact":
      return "WRONG_CONTACT";
    case "callback":
      return "FOLLOW_UP_REQUIRED";
  }
  if (attempt?.status === "no_answer") return "NO_ANSWER";
  if (attempt?.status === "voicemail") return "LEFT_VOICEMAIL";
  if (attempt?.callResult === "connected" && attempt?.emailResentAt) return "FOLLOW_UP_REQUIRED";
  return "CALL_DROPPED";
}

/** Human-readable call_summary for MDR's call-result. */
export function buildCallSummary(attempt: HydratedDocument<any>): string {
  const note = attempt?.outcomeNote ? ` Carrier said: "${attempt.outcomeNote}".` : "";
  const resent = attempt?.emailResentAt ? ` Rate confirmation email resent${attempt?.emailResentTo ? ` to ${attempt.emailResentTo}` : ""}.` : "";
  switch (mapToMdrCallStatus(attempt)) {
    case "SHIPMENT_ACCEPTED":
      return `Carrier accepted the shipment and will sign the rate confirmation.${note}${resent}`;
    case "SHIPMENT_DECLINED":
      return `Carrier declined the shipment${attempt?.declineReason ? ` (${String(attempt.declineReason).replace(/_/g, " ")})` : ""}.${note}${resent}`;
    case "WRONG_CONTACT":
      return `Wrong person or number.${note}`;
    case "FOLLOW_UP_REQUIRED":
      return attempt?.callResult === "callback"
        ? `Carrier asked for a follow-up call${attempt?.callbackAt ? ` at ${new Date(attempt.callbackAt).toISOString()}` : ""}${attempt?.callbackReason ? ` (${attempt.callbackReason})` : ""}.${resent}`
        : `Spoke with the carrier; no final decision yet.${resent}`;
    case "NO_ANSWER":
      return "No answer.";
    case "LEFT_VOICEMAIL":
      return "Left a voicemail.";
    case "CALL_DROPPED":
    default:
      return attempt?.status === "failed"
        ? `Call failed (${attempt?.endedReason ?? "unknown reason"}).`
        : "Call connected but ended before an outcome was reached.";
  }
}
