/**
 * Vapi Live Call Control (docs.vapi.ai/calls/call-features) — copied from
 * Agent 3. Each call gets its own control URL (call.monitor.controlUrl, saved
 * on the attempt at dial time) that lets our server end an active call
 * outside the model's turn loop. Used when Everly is stuck in a phone menu
 * (IVR) with nobody to talk to: the call is hung up silently.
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
