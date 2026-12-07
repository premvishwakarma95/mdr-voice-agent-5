/**
 * MDR Agent 5 endpoints — "Voice Team API Guide – Rate Confirmation Alert
 * Call" (2026-12-07). Two APIs, both keyed by the unique_id MDR sent in its
 * webhook: API 1 /responded (before every call) and API 2 /call-result
 * (after every call). The old resend-email API is gone.
 *
 * Paths are built from MDR_API_BASE_URL rather than taken from the payload's
 * `callbacks` URLs, so our Bearer token only ever goes to the configured MDR host.
 */
import { mdrGet, mdrPost, MdrApiError } from "./client.js";

const base = (uniqueId: string) => `/rate-confirmation-call/${encodeURIComponent(uniqueId)}`;

export interface CallStopStatus {
  uniqueId: string;
  /** true → do NOT call this carrier. */
  stopped: boolean;
  reason: string | null;
  /** Set when the check itself failed (network error, bad response) — stopped is forced true. */
  error?: string;
}

/**
 * MDR's fixed call_status vocabulary for API 2 (uppercase exactly).
 * CALL_ANSWERED and WRONG_CONTACT stop the calls on MDR's side; the other
 * three are retried up to the maximum attempts.
 */
export type MdrCallStatus = "CALL_ANSWERED" | "WRONG_CONTACT" | "NO_ANSWER" | "LEFT_VOICEMAIL" | "CALL_DROPPED";

/**
 * API 1 — GET /rate-confirmation-call/{unique_id}/responded. Must be called
 * right before every dial; dial only when data.should_call === true.
 *
 * Never throws. A 404 (unknown unique_id) is a real "don't call" answer.
 * Any other failure (network, 5xx, bad shape) is returned with `error` set
 * and stopped: true — fail safe, never dial blind; the caller skips this
 * time only and asks again next cycle.
 */
export async function checkCarrierResponded(uniqueId: string): Promise<CallStopStatus> {
  try {
    const res = await mdrGet<{
      success?: boolean;
      data?: {
        should_call?: boolean;
        responded?: boolean;
        answered?: boolean;
        max_attempt_reached?: boolean;
        call_stopped_by_broker?: boolean;
      };
    }>(`${base(uniqueId)}/responded`);

    const shouldCall = res?.data?.should_call;
    if (!res?.success || typeof shouldCall !== "boolean") {
      const error = `unexpected /responded response: ${JSON.stringify(res)}`;
      console.error(`responded (${uniqueId}): ${error}`);
      return { uniqueId, stopped: true, reason: null, error };
    }
    if (shouldCall) return { uniqueId, stopped: false, reason: null };

    const d = res.data!;
    const reason = d.responded
      ? "confirmed in their TMS system"
      : d.answered
        ? "a call was already answered"
        : d.max_attempt_reached
          ? "max attempts reached"
          : d.call_stopped_by_broker
            ? "stopped by the broker"
            : "should_call=false";
    return { uniqueId, stopped: true, reason };
  } catch (err: any) {
    if (err instanceof MdrApiError && err.status === 404) {
      return { uniqueId, stopped: true, reason: "unknown unique_id at MDR (404)" };
    }
    const error = err?.message ?? String(err);
    console.error(`responded (${uniqueId}) failed: ${error}`);
    return { uniqueId, stopped: true, reason: null, error };
  }
}

/**
 * API 2 — POST /rate-confirmation-call/{unique_id}/call-result, once per call
 * attempt. call_id must be unique (we send the Vapi call id); a duplicate
 * call_id comes back 422 — the caller treats that as "already reported".
 * Extra fields are stored by MDR as-is. Throws on failure.
 */
export async function submitCallResult(
  uniqueId: string,
  body: {
    call_id: string;
    call_status: MdrCallStatus;
    call_attempt?: number;
    call_duration_seconds?: number;
    call_summary?: string;
    recording_url?: string;
    called_at?: string;
    [extra: string]: unknown;
  }
): Promise<unknown> {
  // Drop undefined/null so MDR never receives explicit nulls for fields we don't have.
  const clean = Object.fromEntries(Object.entries(body).filter(([, v]) => v !== undefined && v !== null));
  return mdrPost(`${base(uniqueId)}/call-result`, clean);
}

/** True when MDR's 422 says this call_id was already stored (a retried report). */
export function isDuplicateCallId(err: unknown): boolean {
  if (!(err instanceof MdrApiError) || err.status !== 422) return false;
  const errors = (err.body as any)?.errors;
  return Boolean(errors && typeof errors === "object" && "call_id" in errors && /taken/i.test(JSON.stringify(errors.call_id)));
}
