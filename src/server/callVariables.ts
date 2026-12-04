/**
 * Builds the Vapi variableValues for an Agent 5 call (carrier rate
 * confirmation reminder) from MDR's webhook payload: quote, broker, carrier.
 *
 * Wording follows MDR's "Everly Call Transcripts – Carrier Rate Confirmation
 * Reminder" (2026-12-03): every value is turned into the exact spoken form
 * here, in code, so the voice never has to guess how to say an ID, a ZIP or
 * an amount:
 *   carrier name   REDAS INC            -> "Redas Inc"
 *   shipment id    132622621            -> "one three two, six two two, six two one"
 *   origin/dest    San Pedro, CA 90731  -> "San Pedro, California" (no ZIP)
 *   equipment      20 ft                -> "twenty-foot container"
 *   weight         30,157 lbs           -> "about thirty thousand pounds"
 *   rate           850.00               -> "eight hundred fifty dollars"
 *   container/MBOL TIIU2949900          -> "T I I U, two nine four, nine nine zero zero" (only if asked)
 *   email          dispatch@redasinc.com -> "dispatch at redasinc dot com"
 *
 * Same rule as Agent 4: a null/empty value is never mentioned — every
 * sentence below is assembled only from the fields MDR actually sent.
 */
import { greetingForTimezone, formatCurrentTime, isValidTimezone } from "./callingWindow.js";

export interface RateConfirmationPayload {
  unique_id?: string;
  email_subject?: string | null;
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
  phone?: string | null;
  timezone?: string | null;
}

/** null, undefined, and blank/whitespace-only strings all count as "not provided". */
function present(value: unknown): value is string | number {
  if (value === null || value === undefined) return false;
  if (typeof value === "string") return value.trim() !== "";
  return typeof value === "number" && Number.isFinite(value);
}

// ---------- numbers in words ----------

const DIGIT_WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];
const ONES = [
  "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten",
  "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen",
];
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];

function underThousand(n: number): string {
  const parts: string[] = [];
  if (n >= 100) {
    parts.push(`${ONES[Math.floor(n / 100)]} hundred`);
    n %= 100;
  }
  if (n >= 20) {
    parts.push(n % 10 ? `${TENS[Math.floor(n / 10)]}-${ONES[n % 10]}` : TENS[Math.floor(n / 10)]);
  } else if (n > 0 || parts.length === 0) {
    parts.push(ONES[n]);
  }
  return parts.join(" ");
}

/** 850 -> "eight hundred fifty", 30000 -> "thirty thousand", 1250000 -> "one million two hundred fifty thousand". */
export function numberToWords(value: number): string {
  let n = Math.floor(Math.abs(value));
  if (n === 0) return "zero";
  const scales = ["", "thousand", "million", "billion"];
  const parts: string[] = [];
  for (let i = 0; n > 0 && i < scales.length; i++) {
    const chunk = n % 1000;
    if (chunk) parts.unshift(scales[i] ? `${underThousand(chunk)} ${scales[i]}` : underThousand(chunk));
    n = Math.floor(n / 1000);
  }
  return parts.join(" ");
}

/** Digits in groups of three, word by word; a lone last digit joins the group before it ("2949900" -> "two nine four, nine nine zero zero"). */
function spokenDigitRun(digits: string): string {
  const groups: string[] = [];
  for (let i = 0; i < digits.length; i += 3) groups.push(digits.slice(i, i + 3));
  if (groups.length > 1 && groups[groups.length - 1].length === 1) {
    groups[groups.length - 2] += groups.pop();
  }
  return groups.map((g) => g.split("").map((d) => DIGIT_WORDS[Number(d)]).join(" ")).join(", ");
}

/**
 * Any ID read character by character: letters spelled, digits in groups.
 * "132622621" -> "one three two, six two two, six two one",
 * "MAEU279022464" -> "M A E U, two seven nine, zero two two, four six four".
 */
export function spokenId(value: string | number): string {
  const runs = String(value).toUpperCase().replace(/[^A-Z0-9]/g, "").match(/[A-Z]+|[0-9]+/g) ?? [];
  return runs.map((run) => (/^\d/.test(run) ? spokenDigitRun(run) : run.split("").join(" "))).join(", ");
}

/** "+18474238330" / "8474238330" -> "eight four seven, four two three, eight three three zero"; other numbers in groups. */
export function spokenPhone(value: string | number): string {
  const raw = String(value).trim();
  let digits = raw.replace(/\D/g, "");
  const international = raw.startsWith("+") && !raw.startsWith("+1");
  if (!international && digits.length === 11 && digits.startsWith("1")) digits = digits.slice(1);
  if (!international && digits.length === 10) {
    return [digits.slice(0, 3), digits.slice(3, 6), digits.slice(6)]
      .map((g) => g.split("").map((d) => DIGIT_WORDS[Number(d)]).join(" "))
      .join(", ");
  }
  return spokenDigitRun(digits);
}

// ---------- names, places, amounts ----------

const UPPERCASE_WORDS = new Set(["LLC", "LLP", "LP", "USA", "US", "MDR", "TMS", "II", "III", "IV", "DBA"]);

/** "REDAS INC" -> "Redas Inc"; names that already have lowercase letters are kept as written. */
export function spokenCompanyName(value: string): string {
  const v = String(value).trim().replace(/\s+/g, " ");
  if (/[a-z]/.test(v)) return v;
  return v
    .split(" ")
    .map((w) => (UPPERCASE_WORDS.has(w.replace(/[^A-Z]/g, "")) ? w : w.charAt(0) + w.slice(1).toLowerCase()))
    .join(" ");
}

const US_STATES: Record<string, string> = {
  AL: "Alabama", AK: "Alaska", AZ: "Arizona", AR: "Arkansas", CA: "California", CO: "Colorado",
  CT: "Connecticut", DE: "Delaware", DC: "Washington D.C.", FL: "Florida", GA: "Georgia", HI: "Hawaii",
  ID: "Idaho", IL: "Illinois", IN: "Indiana", IA: "Iowa", KS: "Kansas", KY: "Kentucky", LA: "Louisiana",
  ME: "Maine", MD: "Maryland", MA: "Massachusetts", MI: "Michigan", MN: "Minnesota", MS: "Mississippi",
  MO: "Missouri", MT: "Montana", NE: "Nebraska", NV: "Nevada", NH: "New Hampshire", NJ: "New Jersey",
  NM: "New Mexico", NY: "New York", NC: "North Carolina", ND: "North Dakota", OH: "Ohio", OK: "Oklahoma",
  OR: "Oregon", PA: "Pennsylvania", RI: "Rhode Island", SC: "South Carolina", SD: "South Dakota",
  TN: "Tennessee", TX: "Texas", UT: "Utah", VT: "Vermont", VA: "Virginia", WA: "Washington",
  WV: "West Virginia", WI: "Wisconsin", WY: "Wyoming", PR: "Puerto Rico",
};

/** "San Pedro, CA 90731" -> "San Pedro, California"; ZIP dropped, state spelled out, anything else kept. */
export function spokenPlace(value: string): string {
  const parts = String(value)
    .replace(/\b\d{5}(?:-\d{4})?\b/g, "")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length > 1 && /^(US|USA)$/i.test(parts[parts.length - 1])) parts.pop();
  if (parts.length > 1) {
    const last = parts[parts.length - 1].toUpperCase();
    if (US_STATES[last]) parts[parts.length - 1] = US_STATES[last];
  }
  return parts.join(", ");
}

/** Standard container type codes -> words, so TTS doesn't say "twenty feet r" for 20' FR. */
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

/** "20 ft" -> "twenty-foot container", "40HC" -> "forty-foot high cube"; unknown text is left as-is. */
export function spokenEquipment(value: string): string {
  const v = String(value).trim();
  const withCode = v.match(/^(\d{2})\s*(?:'|’|ft\.?|feet|foot)?\s*-?\s*([A-Za-z]{2})$/i);
  if (withCode) {
    const words = EQUIPMENT_CODES[withCode[2].toUpperCase()];
    if (words) return `${numberToWords(Number(withCode[1]))}-foot ${words}`;
  }
  const sizeOnly = v.match(/^(\d{2})\s*(?:'|’|ft\.?|feet|foot)$/i);
  if (sizeOnly) return `${numberToWords(Number(sizeOnly[1]))}-foot container`;
  return v;
}

function parseAmount(value: string | number): number {
  return Number(String(value).replace(/[$,\s]|lbs?\.?|pounds?/gi, ""));
}

/** "850.00" -> "eight hundred fifty dollars", "1234.50" -> "one thousand two hundred thirty-four dollars and fifty cents". */
export function spokenMoney(value: string | number): string {
  const n = parseAmount(value);
  if (!Number.isFinite(n)) return String(value).trim();
  const dollars = Math.floor(n);
  const cents = Math.round((n - dollars) * 100);
  const d = `${numberToWords(dollars)} ${dollars === 1 ? "dollar" : "dollars"}`;
  return cents ? `${d} and ${numberToWords(cents)} cents` : d;
}

/** "30,157 lbs" -> "about thirty thousand pounds" (nearest thousand; under 1,000 to the nearest hundred). */
export function spokenWeight(value: string | number): string {
  const n = parseAmount(value);
  if (!Number.isFinite(n) || n <= 0) return String(value).trim();
  const rounded = n >= 1000 ? Math.round(n / 1000) * 1000 : Math.max(100, Math.round(n / 100) * 100);
  return `${rounded === n ? "" : "about "}${numberToWords(rounded)} pounds`;
}

/** "dispatch@redasinc.com" -> "dispatch at redasinc dot com". */
export function spokenEmail(value: string): string {
  return String(value)
    .trim()
    .toLowerCase()
    .replace(/@/g, " at ")
    .replace(/\./g, " dot ")
    .replace(/_/g, " underscore ")
    .replace(/-/g, " dash ")
    .replace(/\s+/g, " ")
    .trim();
}

export const DEFAULT_EMAIL_SUBJECT_START = "Reminder: Please Sign Rate Confirmation";

/**
 * Only the start of the subject, to help the carrier find the email:
 * "Reminder (1-Hour Follow-Up): Please Sign Rate Confirmation for Shipment #… (…)" ->
 * "Reminder: Please Sign Rate Confirmation". MDR's sample payload has no
 * email_subject yet, so the default is the start MDR's transcript uses.
 */
export function emailSubjectStart(subject: unknown): string {
  if (!present(subject)) return DEFAULT_EMAIL_SUBJECT_START;
  const s = String(subject)
    .replace(/\([^)]*\)/g, "")
    .split(/\s+for\s+shipment\b|\s+for\s+#|#/i)[0]
    .replace(/\s+:/g, ":")
    .replace(/\s+/g, " ")
    .trim();
  return s || DEFAULT_EMAIL_SUBJECT_START;
}

// ---------- sentences the prompt reads ----------

const carrierName = (p: RateConfirmationPayload) => (present(p?.carrier?.name) ? spokenCompanyName(String(p.carrier.name)) : "");

/** "Adience Developer Test 1 at MDR", or just "MDR" without a broker name. */
function callingFor(p: RateConfirmationPayload): string {
  return present(p?.broker?.name) ? `${String(p.broker.name).trim()} at MDR` : "MDR";
}

/**
 * "shipment one three two, six two two, six two one, a twenty-foot container
 * from San Pedro, California to Memphis, Tennessee" — parts left out when missing.
 */
export function shipmentIntro(payload: RateConfirmationPayload): string {
  const q = payload?.quote;
  const id = present(q?.shipment_id) ? `shipment ${spokenId(q.shipment_id)}` : "a shipment";
  const equipment = present(q?.equipment) ? spokenEquipment(String(q.equipment)) : "";
  const article = equipment ? (/^[aeiou]/i.test(equipment) ? "an" : "a") : "";
  const from = present(q?.origin) ? spokenPlace(String(q.origin)) : "";
  const to = present(q?.destination) ? spokenPlace(String(q.destination)) : "";
  const route = from && to ? `from ${from} to ${to}` : from ? `from ${from}` : to ? `to ${to}` : "";
  const what = [equipment ? `${article} ${equipment}` : "", route].filter(Boolean).join(" ");
  return what ? `${id}, ${what}` : id;
}

/** "The agreed rate is eight hundred fifty dollars for about thirty thousand pounds." */
export function rateLine(payload: RateConfirmationPayload): string {
  const q = payload?.quote;
  const rate = present(q?.carrier_buy_rate) ? spokenMoney(q.carrier_buy_rate) : "";
  const weight = present(q?.weight) ? spokenWeight(q.weight) : "";
  if (rate && weight) return `The agreed rate is ${rate} for ${weight}.`;
  if (rate) return `The agreed rate is ${rate}.`;
  return "";
}

/** Details Everly gives ONLY when the carrier asks — never read out unprompted. */
export function onlyIfAskedDetails(payload: RateConfirmationPayload): string {
  const q = payload?.quote;
  const lines: string[] = [];
  if (present(q?.container_number)) lines.push(`Container number: ${spokenId(q.container_number)}`);
  if (present(q?.mbol)) lines.push(`MBOL (Master Bill of Lading): ${spokenId(q.mbol)}`);
  if (present(q?.customer_reference_number)) lines.push(`Reference number: ${spokenId(q.customer_reference_number)}`);
  if (present(q?.commodity_description)) lines.push(`Commodity (what's in the container): ${String(q.commodity_description).trim().toLowerCase()}`);
  if (present(q?.weight)) lines.push(`Weight: ${spokenWeight(q.weight)}`);
  if (present(q?.equipment)) lines.push(`Equipment: ${spokenEquipment(String(q.equipment))}`);
  return lines.length ? lines.join("\n") : "(none)";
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

/** MDR's voicemail (under 30 seconds), built server-side so a missing field never leaves a gap. */
export function buildVoicemailMessage(payload: RateConfirmationPayload): string {
  const name = carrierName(payload);
  const q = payload?.quote;
  const from = present(q?.origin) ? spokenPlace(String(q.origin)) : "";
  const to = present(q?.destination) ? spokenPlace(String(q.destination)) : "";
  const id = present(q?.shipment_id) ? `shipment ${spokenId(q.shipment_id)}` : "a shipment";
  const route = from && to ? `, from ${from} to ${to}` : "";
  const email = present(payload?.carrier?.email) ? ` to ${spokenEmail(String(payload.carrier.email))}` : "";
  return (
    `Hi, this is Everly, an AI assistant calling on behalf of ${callingFor(payload)}${name ? `, for ${name}` : ""}. ` +
    `I'm calling about ${id}${route}. The rate confirmation hasn't been confirmed in your TMS system yet. ` +
    `Please open the email we sent${email} and use the link inside to confirm the shipment in your TMS system, ` +
    "so we can finalize dispatch. Thank you."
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
  const now = new Date();
  const phone = payload?.phone ?? payload?.carrier?.phone;
  return {
    carrierName: carrierName(payload) || "the carrier",
    callingFor: callingFor(payload),
    shipmentIntro: shipmentIntro(payload),
    shipmentNumber: present(payload?.quote?.shipment_id) ? spokenId(payload.quote.shipment_id) : "",
    rateLine: rateLine(payload),
    onlyIfAsked: onlyIfAskedDetails(payload),
    carrierEmail: present(payload?.carrier?.email) ? spokenEmail(String(payload.carrier.email)) : "",
    emailSubjectStart: emailSubjectStart(payload?.email_subject),
    phoneSpoken: present(phone) ? spokenPhone(phone) : "",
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
