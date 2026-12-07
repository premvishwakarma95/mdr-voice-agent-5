/**
 * Function-calling tools for Agent 5 (Everly — rate confirmation alert).
 * Same rules as Agent 4: no internal ids (unique_id) are LLM-supplied
 * parameters — the server resolves them from message.call.id.
 * Two outcomes only (MDR's Rate Confirmation Alert, 2026-12-07):
 * alert_delivered (CALL_ANSWERED) and log_wrong_contact (WRONG_CONTACT).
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
 * 2026-12-04 local test call). All tools here stay silent.
 */
const SILENT = [{ type: "request-start" as const, content: "", blocking: false }];

export const IVR_FAILURE_REASONS = ["IVR_NO_MATCH", "IVR_DEAD_END", "IVR_LOOP", "IVR_NO_ANSWER"] as const;

export const TOOLS = [
  {
    type: "function" as const,
    function: {
      name: "alert_delivered",
      description:
        "The carrier heard the alert and has nothing more to ask (they acknowledged, asked something you answered, " +
        "said they can't cover it, or asked to be called later). Ends the call: the system says the closing line. " +
        "Call it with no words of your own in the same turn.",
      parameters: {
        type: "object",
        properties: {
          carrierResponse: {
            type: "string",
            description: "what the carrier said or asked, in a few words, e.g. 'acknowledged', 'asked for container number and $1000'",
          },
        },
        required: ["carrierResponse"],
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
        "The number is wrong, or this person/company isn't the carrier. Stops further calls; the system apologises " +
        "and ends the call. Call it with no words of your own in the same turn.",
      parameters: {
        type: "object",
        properties: { note: { type: "string", description: "who you reached, e.g. 'a body shop'" } },
        required: ["note"],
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
