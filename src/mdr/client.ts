/**
 * Thin fetch wrapper for MDR's API (same pattern as Agent 4): Bearer
 * MDR_API_KEY against MDR_API_BASE_URL. Throws MdrApiError on non-2xx with
 * the status + parsed body, and surfaces the real network cause instead of
 * "fetch failed". Content-Type is only sent with a body (per MDR's guide).
 */
import "dotenv/config";

export class MdrApiError extends Error {
  constructor(
    message: string,
    public status: number,
    public body: unknown
  ) {
    super(message);
  }
}

async function mdrRequest<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  const base = process.env.MDR_API_BASE_URL;
  const key = process.env.MDR_API_KEY;
  if (!base || !key) throw new Error("Missing MDR_API_BASE_URL or MDR_API_KEY");

  const headers: Record<string, string> = { Authorization: `Bearer ${key}`, Accept: "application/json" };
  if (body !== undefined) headers["Content-Type"] = "application/json";

  let res: Response;
  try {
    res = await fetch(`${base}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20_000),
    });
  } catch (err: any) {
    throw new Error(`MDR ${method} ${path} failed: ${err?.cause?.message ?? err?.message ?? err}`);
  }

  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    // non-JSON body, keep raw text
  }
  if (!res.ok) {
    throw new MdrApiError(`MDR ${method} ${path} → HTTP ${res.status}: ${text.slice(0, 300)}`, res.status, parsed);
  }
  return parsed as T;
}

export const mdrGet = <T = any>(path: string) => mdrRequest<T>("GET", path);
export const mdrPost = <T = any>(path: string, body?: unknown) => mdrRequest<T>("POST", path, body);
