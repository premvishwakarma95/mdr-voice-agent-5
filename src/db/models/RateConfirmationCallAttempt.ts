/**
 * Agent 5's operational/audit record — one document per dial attempt, same
 * role as Agent 4's CallAttempt. Cadence/MAX_CALL_ATTEMPTS are counted from
 * these, every tool call resolves its context from vapiCallId here, and the
 * end-of-call handler writes the outcome + MDR call-result push status here.
 *
 * Unique {uniqueId, attemptNumber} makes dial creation idempotent: a
 * duplicate-key error means another dispatch run already claimed that slot.
 */
import { Schema, model } from "mongoose";

const callAttemptSchema = new Schema(
  {
    // MDR's unique_id for the rate-confirmation request.
    uniqueId: { type: String, required: true, index: true },
    attemptNumber: { type: Number, required: true },

    scheduledFor: { type: Date, required: true },
    // True when this attempt was dialed at a carrier-requested callback time.
    isCallback: { type: Boolean, default: false },
    // Indexed: every tool-call and end-of-call webhook looks the attempt up by this.
    vapiCallId: { type: String, index: true, sparse: true },
    // Timezone used for the calling window/greeting on this attempt.
    timezone: String,
    phoneDialed: String,
    // Vapi Live Call Control URL (call.monitor.controlUrl) — used to hang up an IVR dead end.
    controlUrl: String,

    status: {
      type: String,
      enum: ["in_progress", "completed", "no_answer", "voicemail", "failed"],
      default: "in_progress",
      index: true,
    },

    // Set by tool calls mid-call; filled in by end-of-call if no tool fired.
    callResult: {
      type: String,
      // follow_up: carrier needs time (no set callback time) -> FOLLOW_UP_REQUIRED.
      // ivr_failed: stuck in a phone menu, never reached a person -> NO_ANSWER.
      enum: ["accepted", "declined", "callback", "follow_up", "wrong_contact", "connected", "voicemail", "ivr_failed"],
    },
    outcomeNote: String,
    declineReason: String,

    // schedule_callback
    callbackAt: Date,
    callbackReason: String,

    // resend_rate_confirmation_email (MDR API 2)
    emailResentAt: Date,
    emailResentTo: String,
    emailResendError: String,

    // Phone menu (IVR), same as Agent 3: one entry per key pressed, and why
    // navigation gave up (IVR_NO_MATCH / IVR_DEAD_END / IVR_LOOP / IVR_NO_ANSWER).
    ivrSteps: { type: [Schema.Types.Mixed], default: undefined },
    ivrFailureReason: String,

    // End-of-call artifacts
    transcript: String,
    // Playable signed link — the exact recording_url sent to MDR's call-result.
    recordingUrl: String,
    // Vapi's private R2 path (not playable without credentials) — debug only.
    rawRecordingUrl: String,
    summary: String,
    endedReason: String,
    startedAt: Date,
    endedAt: Date,
    durationSeconds: { type: Number, default: 0 },
    vapiCost: Number,
    twilioCallSid: String,
    twilioCost: Number,

    // MDR call-result push (API 3) — set once, so a retried end-of-call-report
    // webhook never double-reports the same call.
    mdrResultStatus: String,
    mdrResultSubmittedAt: Date,
    mdrResultError: String,
  },
  { timestamps: true }
);

callAttemptSchema.index({ uniqueId: 1, attemptNumber: 1 }, { unique: true });

export const RateConfirmationCallAttempt = model("RateConfirmationCallAttempt", callAttemptSchema);
