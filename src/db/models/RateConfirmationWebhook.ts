/**
 * Raw-capture store for every inbound MDR Agent 5 webhook payload (rate
 * confirmation call request). Stored as-is, unparsed, so real traffic can be
 * inspected even if extraction has a bug. Same role as Agent 4's
 * WebhookResponse, in its own collection.
 */
import { Schema, model } from "mongoose";

const rateConfirmationWebhookSchema = new Schema({
  timestamp: { type: Date, required: true, default: Date.now },
  data: { type: Schema.Types.Mixed, required: true },
  // "live" for real MDR deliveries; "test" for manual test sends (?source=test).
  source: { type: String, enum: ["live", "test"], required: true, default: "live" },
});

export const RateConfirmationWebhook = model("RateConfirmationWebhook", rateConfirmationWebhookSchema);
