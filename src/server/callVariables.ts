/**
 * Builds the Vapi variableValues for an Agent 5 call (carrier rate
 * confirmation reminder) from MDR's webhook payload: quote, broker, carrier.
 *
 * Same rule as Agent 4: speak every value MDR provides, but if a value is
 * null/empty, don't mention that field at all. So `shipmentDetails` is
 * pre-rendered here with only the present fields, and the prompt reads it
 * as-is. Every field is read with optional chaining — a missing object or
 * field never throws, it's just left out.
 *
 * NOTE: the spoken wording (first message, voicemail, which details are read)
 * is a placeholder until the client's transcript arrives.
 */
import { greetingForTimezone, formatCurrentTime, isValidTimezone } from "./callingWindow.js";

export interface RateConfirmationPayload {
  unique_id?: string;
  quote?: {
    id?: number;
    shipment_id?: string | number | null;
    tai_spot_quote_id?: string | number | null;
    origin?: string | null;
    destination?: string | null;
    equipment?: string | null;
    weight?: string | number | null;
    carrier_buy_rate?: string | number | null;
    customer_reference_number?: string | null;
    container_number?: string | null;
    mbol?: string | null;
    commodity_description?: string | null;
  } | null;
  broker?: { name?: string | null; email?: string | null } | null;
  carrier?: {
    id?: number;
    carrier_master_id?: string | null;
    name?: string | null;
    motor_carrier_number?: string | null;
    dot_number?: string | null;
    phone?: string | null;
    email?: string | null;
    timezone?: string | null;
  } | null;
  timezone?: string | null;
}

/** null, undefined, and blank/whitespace-only strings all count as "not provided". */
function present(value: unknown): value is string | number {
  if (value === null || value === undefined) return false;
  if (typeof value === "string") return value.trim() !== "";
  return typeof value === "number" && Number.isFinite(value);
}

/** "TIIU2949900" -> "T I I U 2 9 4 9 9 0 0" so TTS reads IDs character by character. */
export function spellOut(value: string | number): string {
  return String(value).trim().replace(/\s+/g, "").split("").join(" ");
}

/** Standard container type codes -> words, so TTS doesn't say "20 feet r" for 20' FR. */
const EQUIPMENT_CODES: Record<string, string> = {
  FR: "flat rack",
  OT: "open top",
  HC: "high cube",
  HQ: "high cube",
  DV: "dry van",
  DC: "dry container",
  GP: "general purpose",
  RF: "reefer",
  RE: "reefer",
  RH: "high cube reefer",
  TK: "tank",
  PL: "platform",
};

/** "20 ft" -> "20-foot container", "40HC" -> "40-foot high cube"; unknown text is left as-is. */
export function spokenEquipment(value: string): string {
  const v = String(value).trim();
  const withCode = v.match(/^(\d{2})\s*(?:'|’|ft\.?|feet|foot)?\s*-?\s*([A-Za-z]{2})$/i);
  if (withCode) {
    const words = EQUIPMENT_CODES[withCode[2].toUpperCase()];
    if (words) return `${withCode[1]}-foot ${words}`;
  }
  const sizeOnly = v.match(/^(\d{2})\s*(?:'|’|ft\.?|feet|foot)$/i);
  if (sizeOnly) return `${sizeOnly[1]}-foot container`;
  return v;
}

/** "850.00" -> "$850", "1234.50" -> "$1,234.50"; non-numeric text is left as-is. */
export function spokenMoney(value: string | number): string {
  const n = Number(String(value).replace(/[$,\s]/g, ""));
  if (!Number.isFinite(n)) return String(value).trim();
  return Number.isInteger(n)
    ? `$${n.toLocaleString("en-US")}`
    : `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** "30,157 lbs" -> "30,157 pounds". */
function spokenWeight(value: string | number): string {
  return String(value).trim().replace(/\blbs?\.?$/i, "pounds");
}

/** Spoken shipment lines — only fields MDR actually sent. */
export function buildShipmentDetails(payload: RateConfirmationPayload): string {
  const q = payload?.quote;
  const lines: string[] = [];
  if (present(q?.shipment_id)) lines.push(`Shipment ID: ${spellOut(q.shipment_id)}`);
  if (present(q?.origin)) lines.push(`Origin: ${q.origin}`);
  if (present(q?.destination)) lines.push(`Destination: ${q.destination}`);
  if (present(q?.equipment)) lines.push(`Equipment: ${spokenEquipment(String(q.equipment))}`);
  if (present(q?.container_number)) lines.push(`Container number: ${spellOut(q.container_number)}`);
  if (present(q?.carrier_buy_rate)) lines.push(`Rate: ${spokenMoney(q.carrier_buy_rate)}`);
  return lines.join("\n");
}

/** IANA zone for the calling window/greeting: payload's own if valid, else CALLING_TIMEZONE, else US Eastern. */
export function resolveTimezone(request: { timezone?: string | null } | null | undefined): string {
  if (isValidTimezone(request?.timezone)) return request.timezone;
  if (isValidTimezone(process.env.CALLING_TIMEZONE)) return process.env.CALLING_TIMEZONE;
  return "America/New_York";
}

function formatCurrentDate(timezone: string, at: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
  }).format(at);
}

const carrierName = (p: RateConfirmationPayload) => (present(p?.carrier?.name) ? String(p.carrier.name).trim() : "");

/** "the San Pedro, CA 90731 to Memphis, TN 38116 shipment" — parts omitted when missing. */
export function shipmentPhrase(payload: RateConfirmationPayload): string {
  const q = payload?.quote;
  if (present(q?.origin) && present(q?.destination)) return `the shipment from ${q.origin} to ${q.destination}`;
  if (present(q?.shipment_id)) return `shipment ${spellOut(q.shipment_id)}`;
  return "a recent shipment";
}

/** Opening line, spoken as the per-call firstMessage override. PLACEHOLDER until the client's transcript. */
export function buildFirstMessage(payload: RateConfirmationPayload, timezone: string): string {
  const greeting = greetingForTimezone(timezone);
  const name = carrierName(payload);
  return name
    ? `[warm] ${greeting}! Hi, this is Everly calling on behalf of MDR, My Dray Rate. Am I speaking with ${name}?`
    : `[warm] ${greeting}! Hi, this is Everly calling on behalf of MDR, My Dray Rate. Who am I speaking with?`;
}

/** Voicemail, built server-side so a missing field never leaves a gap. PLACEHOLDER until the client's transcript. */
export function buildVoicemailMessage(payload: RateConfirmationPayload): string {
  const name = carrierName(payload);
  const email = present(payload?.carrier?.email) ? ` to ${payload.carrier.email}` : "";
  return (
    `Hi${name ? ` ${name}` : ""}, this is Everly calling on behalf of MDR, My Dray Rate, about the rate confirmation ` +
    `for ${shipmentPhrase(payload)}. We emailed it${email} and it hasn't been signed yet. ` +
    "Please review and sign it at your earliest convenience. I'll follow up again later. Thank you."
  );
}

export interface CallContext {
  attemptNumber: number;
  isFinalAttempt: boolean;
  /** Set when this call is a carrier-requested callback. */
  callback?: { reason?: string | null } | null;
}

function buildCallbackContext(ctx: CallContext): string {
  if (!ctx?.callback) return "";
  return `This is a callback the carrier asked for${present(ctx.callback.reason) ? ` (reason: ${ctx.callback.reason})` : ""}.`;
}

export function buildCallVariables(payload: RateConfirmationPayload, timezone: string, ctx: CallContext): Record<string, string> {
  const q = payload?.quote;
  const now = new Date();
  return {
    carrierName: carrierName(payload) || "the carrier",
    carrierEmail: present(payload?.carrier?.email) ? String(payload.carrier.email) : "",
    brokerName: present(payload?.broker?.name) ? String(payload.broker.name) : "",
    shipmentPhrase: shipmentPhrase(payload),
    // Pre-filtered: only fields MDR actually provided. Read verbatim.
    shipmentDetails: buildShipmentDetails(payload),
    carrierBuyRate: present(q?.carrier_buy_rate) ? spokenMoney(q.carrier_buy_rate) : "",
    // Everything MDR sent, untouched, for the agent's reference only.
    rawQuote: JSON.stringify(q ?? {}),
    rawCarrier: JSON.stringify(payload?.carrier ?? {}),
    // Time anchors in the carrier's zone — needed for relative callbacks ("in an hour").
    greeting: greetingForTimezone(timezone, now),
    currentDate: formatCurrentDate(timezone, now),
    currentTime: formatCurrentTime(timezone, now),
    timezone,
    attemptStatus: ctx?.isFinalAttempt
      ? "This is the FINAL scheduled call attempt for this carrier."
      : `This is call attempt ${ctx?.attemptNumber ?? 1}.`,
    callbackContext: buildCallbackContext(ctx),
  };
}
