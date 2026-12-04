/**
 * Vapi Live Call Control (docs.vapi.ai/calls/call-features) — copied from
 * Agent 3. Each call gets its own control URL (call.monitor.controlUrl, saved
 * on the attempt at dial time) that lets our server end an active call
 * outside the model's turn loop. Used to hang up silently when Everly is stuck
 * in a phone menu (IVR), and to speak MDR's closing line and hang up after an
 * outcome is recorded (sayAndEndCall).
 */
const TIMEOUT_MS = 15_000;

export async function endCallSilently(controlUrl: string): Promise<void> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(controlUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${process.env.VAPI_API_KEY ?? ""}`,
      },
      body: JSON.stringify({ type: "end-call" }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      console.error(`[callControl] end-call failed: HTTP ${res.status} ${text.slice(0, 300)}`);
    }
  } catch (err) {
    console.error("[callControl] end-call request failed", err);
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Speaks an exact line and hangs up once it has been spoken (Agent 3's
 * sayAndEndCall). Used for MDR's closing lines after an outcome is recorded:
 * on the 2026-12-04 local test calls the model went straight from the
 * outcome tool to endCall and skipped the closing, even when told to say it.
 */
export async function sayAndEndCall(controlUrl: string, content: string): Promise<boolean> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(controlUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${process.env.VAPI_API_KEY ?? ""}`,
      },
      body: JSON.stringify({ type: "say", content, endCallAfterSpoken: true }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      console.error(`[callControl] say failed: HTTP ${res.status} ${text.slice(0, 300)}`);
      return false;
    }
    return true;
  } catch (err) {
    console.error("[callControl] say request failed", err);
    return false;
  } finally {
    clearTimeout(timeout);
  }
}
