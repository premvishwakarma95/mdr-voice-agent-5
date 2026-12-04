# mdr-voice-agent-5

MDR Agent 5 — carrier **rate confirmation reminder** voice agent (Vapi + orchestration service).

Same setup as Agent 4 (Vapi assistant "Everly", same Twilio number / Vapi phone number, same MongoDB,
instant first call from the webhook, 5-minute cron for follow-ups, 4 attempts, calling window,
callbacks, signed recording links, Twilio cost lookup). What differs is the task and MDR's API:
see `Voice_Team_API_Guide_Rate_Confirmation_Call.pdf`.

## Flow

1. MDR POSTs a call request to **`/webhooks/mdr/capture`** (keyed by `unique_id`; carrier phone in `carrier.phone`).
2. Before every dial: **API 1** `GET /rate-confirmation-call/{unique_id}/responded` — dial only if `should_call` is true.
3. During the call, if the carrier asks for the email again: **API 2** `POST .../resend-email` (tool `resend_rate_confirmation_email`).
4. After every call: **API 3** `POST .../call-result` with `call_id` (Vapi call id), `call_status`, attempt, duration, summary, recording URL, transcript.
5. Follow-ups (no answer, voicemail, dropped, needs time, callback, phone menu) come from the cron: 2nd call +1 h, 3rd +2 h, 4th next business morning.

Outcome → MDR `call_status`: accepted → `SHIPMENT_ACCEPTED`, declined → `SHIPMENT_DECLINED`, needs time /
callback → `FOLLOW_UP_REQUIRED`, wrong number → `WRONG_CONTACT`, `NO_ANSWER`, `LEFT_VOICEMAIL`, stuck in a
phone menu → `NO_ANSWER` (summary says so; pending MDR's answer), otherwise `CALL_DROPPED`.
`NO_ANSWER` also covers a call that rang but was rejected by the carrier's network
(`twilio-failed-to-connect-call`); it is sent with 0 seconds.
`call_summary` is Vapi's AI summary (MDR's style) for calls where the carrier actually said something;
fixed text otherwise (no answer, voicemail, phone menu, or only a recorded notice such as "this call is
being recorded" before the hang-up: "The call was answered but the carrier hung up before responding.").
Accepted / declined / wrong contact / `should_call=false` / 4 attempts stop further calls.

## Endpoints

| Method | Path | Auth |
|---|---|---|
| POST | `/webhooks/mdr/capture` (MDR's webhook; `?source=test` for tests) | `Authorization: Bearer <TEST_DISPATCH_API_KEY>` or `x-api-key` |
| POST | `/dispatch/run` (`?dryRun=true`) — run the cron cycle now | same |
| POST | `/vapi/tool-calls` — Vapi tool calls + end-of-call report | `x-vapi-secret` if `VAPI_SERVER_SECRET` set |
| GET | `/recordings/:vapiCallId?sig=…` — playable recording | per-recording signature |
| GET | `/health` | none |

## Database

Same MongoDB cluster as Agent 4, own database: staging = `agent-5-staging`. Collections:
`rateconfirmationwebhooks` (raw payloads), `rateconfirmationrequests`, `rateconfirmationcallattempts`.

## Staging

- Base URL: https://agent5.voice-staging.mydrayrate.com
- MDR webhook: `POST https://agent5.voice-staging.mydrayrate.com/webhooks/mdr/capture`
- Vapi server URL: `https://agent5.voice-staging.mydrayrate.com/vapi/tool-calls`

## Setup

```bash
npm install
cp .env.example .env        # fill in; same Vapi/Twilio/Mongo values as Agent 4
npm run typecheck
npm run assistant:create    # first run creates the Vapi assistant → put its id in EVERLY_ASSISTANT_ID
npm run server:dev
```

`assistant:create` pushes `ORCHESTRATION_WEBHOOK_URL` to Vapi — check it before every push. With
`EVERLY_ASSISTANT_ID` set it updates that assistant instead of creating a new one.

## Script

From MDR's "Everly Call Transcripts – Carrier Rate Confirmation Reminder" (2026-12-03), used as a guide:
Everly says "Hello." first (like Agent 3), introduces herself once a person answers, gives the shipment,
checks the email (resend if needed), holds while they look, then asks whether they're able to take the
shipment. Carriers confirm in their TMS system with the link in the email.
Every spoken value (shipment number, cities, equipment, weight, rate, email) is built in
`src/server/callVariables.ts`; the wording is in `src/assistant/prompt.ts`. We say "shipment", never "load".

**Closing lines.** Everly records the outcome with a tool and says nothing herself; the server then
speaks MDR's closing line plus "Have a great day." and ends the call through Vapi Live Call Control
(`call.monitor.controlUrl`, saved on the attempt at dial time; `src/vapi/callControl.ts`). If that
fails, the tool result gives her the exact line to say before `endCall`. Tools define their own
start message (silent, or "One moment." for the resend), so Vapi's default "This will just take a
sec." filler is never spoken.

**Phone menus (IVR)**, like Agent 3: `dtmf` (Vapi's keypad tool), `reportIvrStep` after each key press,
`reportIvrFailure` when no option fits / dead end / loop; the server then hangs up silently. Limits:
4 menu levels, 6 key presses, same menu 3 times = loop. The server counts levels itself and treats
step reports less than 8 s apart as one menu (the model sometimes reports menu pieces it heard, not
keys it pressed). The keys sent to MDR (`ivr_keys_pressed`) come from Vapi's call log at the end, not
from the reports.

## Testing locally

Test changes with live calls before deploying to staging:

1. Run a local MongoDB and a fake MDR API (answers `/responded` with `should_call: true`, accepts
   `resend-email` and `call-result`), and expose the server with a tunnel (e.g. ngrok).
2. Start the server with env overrides only (no code changes): `MONGODB_URI` (local DB),
   `MDR_API_BASE_URL` (fake MDR), `ORCHESTRATION_WEBHOOK_URL` (tunnel URL + `/vapi/tool-calls`),
   `DISPATCH_CRON_ENABLED=false`.
3. Point the assistant at the tunnel: `ORCHESTRATION_WEBHOOK_URL=<tunnel>/vapi/tool-calls npm run assistant:create`.
4. POST a sample payload to `/webhooks/mdr/capture?source=test` with your own phone in `carrier.phone`.
   For phone menus, use the Vapi number with the "IVR Test Menu (simulator)" assistant.
5. When done, deploy to staging and run `npm run assistant:create` there, which points the assistant
   back at the staging URL.
