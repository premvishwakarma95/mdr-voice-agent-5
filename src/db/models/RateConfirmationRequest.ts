/**
 * One record per MDR rate-confirmation alert request — a carrier whose rate
 * confirmation for a shipment isn't confirmed yet. Upserted from MDR's webhook
 * (src/server/mdrWebhook.ts), keyed on unique_id (the id every MDR Agent 5
 * endpoint takes).
 *
 * Payload blocks mirror MDR's names as-is (quote, broker, carrier, callbacks)
 * and are stored as Mixed — MDR says more fields may be added over time, and
 * the raw copy in RateConfirmationWebhook stays the audit trail either way
 * (quote.tms_company_name arrives this way too).
 *
 * Collection names differ from Agent 4's on purpose: both agents can share
 * one MongoDB database without touching each other's records.
 *
 * stop_call is OUR local "don't dial again" flag (alert given, wrong
 * contact, max attempts, or MDR's /responded said should_call=false). The
 * webhook upsert only ever sets it on insert ($setOnInsert) — a re-sent
 * webhook must never un-stop a request.
 */
import { Schema, model } from "mongoose";

const rateConfirmationRequestSchema = new Schema(
  {
    unique_id: { type: String, required: true, unique: true },

    quote: { type: Schema.Types.Mixed },
    broker: { type: Schema.Types.Mixed },
    carrier: { type: Schema.Types.Mixed },
    callbacks: { type: Schema.Types.Mixed },
    // carrier.phone, copied out so dispatch doesn't dig through Mixed.
    phone: String,
    // Optional — not in MDR's payload today; used for the calling window if
    // MDR ever sends one, otherwise CALLING_TIMEZONE from env applies.
    timezone: String,

    stop_call: { type: Boolean, default: false, index: true },
    stop_reason: String,
  },
  { timestamps: true }
);

export const RateConfirmationRequest = model("RateConfirmationRequest", rateConfirmationRequestSchema);
