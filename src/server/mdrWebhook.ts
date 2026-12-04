/**
 * Receiver for MDR's Agent 5 push webhook (carrier rate confirmation call
 * request). MDR retries 3 times, 60 s apart, on any non-2xx — so we 2xx as
 * soon as the raw payload is safely stored.
 *
 * 1. Raw-captures every payload into RateConfirmationWebhook first (audit
 *    safety net — never lost even if extraction below has a bug), then 200s.
 * 2. Upserts a RateConfirmationRequest keyed on unique_id.
 * 3. Immediately runs dispatch.ts's processRequest for it (same as Agent 4):
 *    /responded check → place attempt 1 right now → store the attempt.
 *    No calling-window gate for attempt 1. Attempts 2-4 come from cron.
 *    A re-sent webhook for a request already in progress just goes through
 *    the same checks (cadence/in-progress guard), so it never double-dials.
 *
 * Shape tolerance (learned on Agent 4): accepts the documented flat shape and
 * a `payload`-wrapped one. A payload without unique_id is raw-captured and
 * logged but not turned into a request — every MDR endpoint needs that id.
 *
 * Auth: Authorization: Bearer <TEST_DISPATCH_API_KEY> (or x-api-key).
 * Send ?source=test to tag manual test deliveries.
 */
import { Router } from "express";
import { RateConfirmationRequest, RateConfirmationWebhook } from "../db/models/index.js";
import { requireApiKey } from "./auth.js";
import { processRequest, isMdrStop } from "./dispatch.js";

export const mdrWebhookRouter = Router();

/** Extracts the request fields from either the flat or the payload-wrapped shape. */
export function extractRequest(body: any) {
  const p = body?.payload && typeof body.payload === "object" ? body.payload : body;
  const rawId = body?.unique_id ?? p?.unique_id;
  const uniqueId = typeof rawId === "string" || typeof rawId === "number" ? String(rawId).trim() : "";
  return {
    uniqueId: uniqueId || null,
    fields: {
      quote: p?.quote ?? null,
      broker: p?.broker ?? null,
      carrier: p?.carrier ?? null,
      callbacks: p?.callbacks ?? null,
      ...(p?.email_subject || body?.email_subject ? { email_subject: String(p?.email_subject ?? body?.email_subject) } : {}),
      phone: p?.carrier?.phone != null ? String(p.carrier.phone) : null,
      ...(p?.carrier?.timezone || p?.timezone ? { timezone: p?.carrier?.timezone ?? p?.timezone } : {}),
    },
  };
}

mdrWebhookRouter.post("/capture", requireApiKey, async (req, res) => {
  const source = req.query.source === "test" ? "test" : "live";

  let docId;
  try {
    const doc = await RateConfirmationWebhook.create({ timestamp: new Date(), data: req.body ?? {}, source });
    docId = doc._id;
  } catch (err) {
    console.error("webhook capture: failed to write raw RateConfirmationWebhook:", err);
    res.status(500).json({ ok: false, error: "Failed to record webhook" });
    return;
  }
  res.status(200).json({ ok: true, id: docId });

  const { uniqueId, fields } = extractRequest(req.body);
  console.log(
    `webhook capture: saved ${docId} (${source}) — unique_id=${uniqueId ?? "MISSING"}, shipment=${fields.quote?.shipment_id ?? "?"}, carrier=${fields.carrier?.name ?? "?"}`
  );

  if (uniqueId === null) {
    console.warn(`webhook capture: ${docId} has no unique_id — stored raw only, nothing will be dialed`);
    return;
  }

  try {
    // $set refreshes MDR's data; stop_call is only ever set on insert, so a
    // re-sent webhook can never un-stop a request we've already finished with.
    await RateConfirmationRequest.updateOne(
      { unique_id: uniqueId },
      { $set: fields, $setOnInsert: { stop_call: false } },
      { upsert: true }
    );
    console.log(`webhook capture: upserted rate-confirmation request ${uniqueId}`);
  } catch (err) {
    console.error(`webhook capture: failed to upsert request ${uniqueId}:`, err);
    return;
  }

  // Instant attempt 1 (eligibility check + dial + attempt record).
  try {
    const request = await RateConfirmationRequest.findOne({ unique_id: uniqueId });
    // Our own final stops (accepted, declined, wrong contact, max attempts)
    // are permanent. A stop that came from MDR's /responded is re-checked.
    if (!request || (request.stop_call && !isMdrStop(request.stop_reason))) {
      console.log(`webhook capture: request ${uniqueId} is stopped locally (${request?.stop_reason ?? "no record"}) — not dialing`);
      return;
    }
    const results: Record<string, unknown>[] = [];
    await processRequest(request, results, false, { remaining: 1 }, { fromWebhook: true });
    console.log(`webhook capture: dispatch result for request ${uniqueId}:`, results);
  } catch (err) {
    console.error(`webhook capture: dispatch failed for request ${uniqueId}:`, err);
  }
});
