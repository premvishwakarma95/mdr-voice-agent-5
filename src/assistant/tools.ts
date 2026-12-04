/**
 * Function-calling tools for Agent 5 (Everly — carrier rate confirmation
 * reminder). Same rules as Agent 4: no internal ids (unique_id) are
 * LLM-supplied parameters — the server resolves them from message.call.id.
 * Phone-menu (IVR) tools are copied from Agent 3.
 */

const url = process.env.ORCHESTRATION_WEBHOOK_URL;
if (!url) {
  // Fail loudly instead of silently pushing a localhost URL to Vapi.
  throw new Error("Missing required env var: ORCHESTRATION_WEBHOOK_URL");
}
export const ORCHESTRATION_WEBHOOK_URL = url;

/** Per-tool server config — includes the shared secret when VAPI_SERVER_SECRET is set. */
export function serverConfig() {
  return {
    url: ORCHESTRATION_WEBHOOK_URL,
    ...(process.env.VAPI_SERVER_SECRET ? { secret: process.env.VAPI_SERVER_SECRET } : {}),
  };
}

/**
 * Vapi speaks a default filler ("This will just take a sec.") when a tool
 * starts unless the tool defines its own request-start message (seen on the
 * 2026-12-04 local test call, before both tool results). The resend gets a
 * natural "One moment."; outcome and phone-menu tools stay silent.
 */
const SILENT = [{ type: "request-start" as const, content: "", blocking: false }];
const ONE_MOMENT = [{ type: "request-start" as const, content: "One moment.", blocking: false }];

const DECLINE_REASONS = ["rate_too_low", "no_capacity", "equipment_unavailable", "lane_not_served", "other"] as const;

export const IVR_FAILURE_REASONS = ["IVR_NO_MATCH", "IVR_DEAD_END", "IVR_LOOP", "IVR_NO_ANSWER"] as const;

export const TOOLS = [
  {
    type: "function" as const,
    function: {
      name: "resend_rate_confirmation_email",
      description:
        "Ask MDR to resend the rate confirmation email to the carrier. Use when the carrier says they didn't get it or " +
        "can't find it, and said yes to resending. The result's sentToSpoken is the address it went to, ready to say.",
      parameters: { type: "object", properties: {} },
    },
    server: serverConfig(),
    messages: ONE_MOMENT,
  },
  {
    type: "function" as const,
    function: {
      name: "mark_shipment_accepted",
      description:
        "FINAL: the carrier will take this shipment (they'll confirm it in their TMS system). Set confirmedByCarrier " +
        "true when their yes was clear ('yes, we'll take it'); if it was vague ('probably', 'I think so'), ask first.",
      parameters: {
        type: "object",
        properties: {
          confirmedByCarrier: { type: "boolean", description: "true only when the carrier clearly said they'll take it" },
          note: { type: "string", description: "anything relevant they said, e.g. 'will confirm in TMS within minutes'" },
        },
        required: ["confirmedByCarrier"],
      },
    },
    server: serverConfig(),
    messages: SILENT,
  },
  {
    type: "function" as const,
    function: {
      name: "log_decline",
      description:
        "FINAL and permanent: the carrier can't take this shipment; calls stop and the broker assigns another carrier. " +
        "Only after you confirmed once ('Just to confirm, you're declining shipment …?') and they said yes. Never for " +
        "'not now' / 'need to check' (use log_follow_up or schedule_callback) or a cut-off, unclear 'no'.",
      parameters: {
        type: "object",
        properties: {
          reason: { type: "string", enum: DECLINE_REASONS as unknown as string[] },
          note: { type: "string", description: "what the carrier actually said, in their words" },
          confirmedByCarrier: { type: "boolean", description: "true only if the carrier confirmed they decline" },
        },
        required: ["reason", "note", "confirmedByCarrier"],
      },
    },
    server: serverConfig(),
    messages: SILENT,
  },
  {
    type: "function" as const,
    function: {
      name: "log_wrong_contact",
      description:
        "The number is wrong, or this person/company isn't the carrier. Only after you read the number back and they " +
        "confirmed it's theirs but they aren't the carrier (or they're clearly not the carrier). Stops further calls.",
      parameters: {
        type: "object",
        properties: { note: { type: "string", description: "who you reached, e.g. 'a body shop'" } },
        required: ["note"],
      },
    },
    server: serverConfig(),
    messages: SILENT,
  },
  {
    type: "function" as const,
    function: {
      name: "log_follow_up",
      description:
        "The carrier hasn't decided yet and gave no exact time: checking with their driver, needs to look at it, wants " +
        "to talk to the broker about the rate first. Calls continue on the normal schedule. If they name a time, use " +
        "schedule_callback instead.",
      parameters: {
        type: "object",
        properties: {
          note: { type: "string", description: "what they need and roughly when, e.g. 'checking with driver, about 1 hour'" },
        },
        required: ["note"],
      },
    },
    server: serverConfig(),
    messages: SILENT,
  },
  {
    type: "function" as const,
    function: {
      name: "schedule_callback",
      description: "Record a time the carrier asked to be called back (busy now, right person not available until a time).",
      parameters: {
        type: "object",
        properties: {
          callbackDateTime: {
            type: "string",
            description:
              "plain wall-clock date/time in the carrier's local time, e.g. 2026-12-03T15:30:00. No UTC offset, no 'Z'. " +
              "For relative times ('in an hour'), add to {{currentTime}} on {{currentDate}}.",
          },
          reason: { type: "string", description: "short reason, e.g. 'dispatcher out until 3'" },
        },
        required: ["callbackDateTime"],
      },
    },
    server: serverConfig(),
    messages: SILENT,
  },
  // Phone menus (IVR) — same three tools as Agent 3. dtmf is Vapi's built-in
  // keypad tool (no server; presses never reach our webhook, so end-of-call
  // also reads them from Vapi's message log).
  { type: "dtmf" as const, messages: SILENT },
  {
    type: "function" as const,
    function: {
      name: "reportIvrStep",
      description:
        "Call this ONLY in the same turn as a dtmf key press, right after it, with the key you actually pressed: the " +
        "menu level (1 for the first menu, 2 for the next...), the options you heard as short strings like '2 Dispatch', " +
        "the key, the option text you chose and your confidence 0-1. Never call it just because you heard (part of) a " +
        "menu, and never for a key you didn't press. The answer tells you whether to keep going or stop (then call " +
        "reportIvrFailure).",
      parameters: {
        type: "object",
        properties: {
          level: { type: "number" },
          menu_options: { type: "array", items: { type: "string" } },
          key_pressed: { type: "string" },
          option_selected: { type: "string" },
          confidence: { type: "number" },
        },
        required: ["level", "menu_options", "key_pressed"],
      },
    },
    server: serverConfig(),
    messages: SILENT,
  },
  {
    type: "function" as const,
    function: {
      name: "reportIvrFailure",
      description:
        "Call this when an automated phone menu gives no suitable option (and no operator/representative option " +
        "worked), reaches a dead end, or repeats in a loop, or reportIvrStep told you to stop. reason is IVR_NO_MATCH, " +
        "IVR_DEAD_END, IVR_LOOP or IVR_NO_ANSWER (kept on hold / only recorded messages, no person ever came on). The " +
        "call ends automatically; say nothing.",
      parameters: {
        type: "object",
        properties: { reason: { type: "string", enum: IVR_FAILURE_REASONS as unknown as string[] } },
        required: ["reason"],
      },
    },
    server: serverConfig(),
    messages: SILENT,
  },
  // Vapi's built-in call-termination tool — no server URL, handled natively.
  { type: "endCall" as const },
];
