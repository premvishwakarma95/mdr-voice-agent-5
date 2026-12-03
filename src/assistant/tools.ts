/**
 * Function-calling tools for Agent 5 (Everly — carrier rate confirmation
 * reminder). Same rules as Agent 4: no internal ids (unique_id) are
 * LLM-supplied parameters — the server resolves them from message.call.id.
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

const DECLINE_REASONS = ["rate_too_low", "no_capacity", "equipment_unavailable", "lane_not_served", "other"] as const;

export const TOOLS = [
  {
    type: "function" as const,
    function: {
      name: "resend_rate_confirmation_email",
      description:
        "Ask MDR to resend the rate confirmation reminder email to the carrier. Use when the carrier says they didn't get " +
        "it, can't find it, or asks for a new one — and they said yes to resending. The result's sentTo is the address it went to.",
      parameters: { type: "object", properties: {} },
    },
    server: serverConfig(),
  },
  {
    type: "function" as const,
    function: {
      name: "mark_shipment_accepted",
      description:
        "FINAL: the carrier is interested in this shipment / accepts it and will sign the rate confirmation. Only after " +
        "you asked a plain confirmation question and they clearly said yes.",
      parameters: {
        type: "object",
        properties: {
          confirmedByCarrier: { type: "boolean", description: "true only after the carrier clearly confirmed" },
          note: { type: "string", description: "anything relevant they said, e.g. 'will sign within the hour'" },
        },
        required: ["confirmedByCarrier"],
      },
    },
    server: serverConfig(),
  },
  {
    type: "function" as const,
    function: {
      name: "log_decline",
      description:
        "FINAL and permanent: the carrier is NOT interested in this shipment (declines it); MDR stops calling and emails the broker. Only " +
        "after a plain confirmation question and a clear yes. Never for 'not now' / 'busy' / 'later' (use " +
        "schedule_callback) or a cut-off, unclear 'no'.",
      parameters: {
        type: "object",
        properties: {
          reason: { type: "string", enum: DECLINE_REASONS as unknown as string[] },
          note: { type: "string", description: "what the carrier actually said, in their words" },
          confirmedByCarrier: { type: "boolean", description: "true only if the carrier clearly confirmed they decline" },
        },
        required: ["reason", "note", "confirmedByCarrier"],
      },
    },
    server: serverConfig(),
  },
  {
    type: "function" as const,
    function: {
      name: "log_wrong_contact",
      description: "The number is wrong or this person/company has nothing to do with this carrier or shipment. Stops further calls.",
      parameters: {
        type: "object",
        properties: { note: { type: "string", description: "what they said" } },
        required: ["note"],
      },
    },
    server: serverConfig(),
  },
  {
    type: "function" as const,
    function: {
      name: "schedule_callback",
      description: "Record a time the carrier asked to be called back (busy, needs to check, right person not available).",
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
  },
  // Vapi's built-in call-termination tool — no server URL, handled natively.
  { type: "endCall" as const },
];
