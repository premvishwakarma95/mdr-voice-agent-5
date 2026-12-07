# mdr-voice-agent-5

MDR Agent 5 — carrier **rate confirmation alert** voice agent (Vapi + orchestration service).

A one-way alert: Everly tells the carrier about the shipment and that the rate confirmation email from
their TMS company isn't confirmed yet, then ends the call. She doesn't ask for a decision.

Same setup as Agent 4 (Vapi assistant "Everly", same Twilio number / Vapi phone number, same MongoDB,
instant first call from the webhook, 5-minute cron for retries, calling window, signed recording
links, Twilio cost lookup). What differs is the task and MDR's API: see MDR's "Voice Team API Guide –
Rate Confirmation Alert Call" and "Everly Call Transcripts – Rate Confirmation Alert" (2026-12-07).

## Flow

1. MDR POSTs a call request to **`/webhooks/mdr/capture`** (keyed by `unique_id`; carrier phone in
   `carrier.phone`; the TMS company in `quote.tms_company_name`, "TMS Company" when missing).
2. Before every dial: **API 1** `GET /rate-confirmation-call/{unique_id}/responded` — dial only if `should_call` is true.
3. After every call: **API 2** `POST .../call-result` with `call_id` (Vapi call id), `call_status`, attempt, duration, summary, recording URL, transcript.
4. Retries (no answer, voicemail, dropped, phone menu) come from the cron: 2nd call +1 h, 3rd +2 h.
   At most **3 attempts** per request.

Outcome → MDR `call_status` (MDR's five):

| Situation | `call_status` | Calls |
|---|---|---|
| The carrier heard the alert, whatever they said (tool `alert_delivered`, or the alert is in the transcript when they hung up right after it) | `CALL_ANSWERED` | stop |
| Wrong person or number (tool `log_wrong_contact`) | `WRONG_CONTACT` | stop |
| No pickup, or the call rang but the network rejected it (`twilio-failed-to-connect-call`); 0 seconds | `NO_ANSWER` | retry |
| Stuck in a phone menu (summary says so) | `NO_ANSWER` | retry |
| Voicemail (MDR's message) | `LEFT_VOICEMAIL` | retry |
| Picked up, but the line cut off before the alert was finished | `CALL_DROPPED` | retry |

No accept / decline / callback: "we can't cover it" or "call me later" is still `CALL_ANSWERED`, with
what they said in the summary. Nothing is ever resent.
`call_summary` is Vapi's AI summary in MDR's style ("Alert given. Carrier acknowledged.") for calls
where the carrier actually said something; fixed text otherwise (no answer, voicemail, phone menu, or
only a recorded notice such as "this call is being recorded" before the hang-up).
`CALL_ANSWERED`, `WRONG_CONTACT`, `should_call=false` or 3 attempts stop further calls.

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

From MDR's "Everly Call Transcripts – Rate Confirmation Alert" (2026-12-07), used as a guide:
Everly says "Hello." first (like Agent 3), then once a person answers: "Hi, this is Everly, an AI
assistant calling from MDR on behalf of {broker}. Am I speaking with {carrier}?", then the alert:
"This is a quick alert about shipment {number}, {origin city} to {destination city}: a {equipment},
{weight}, at {rate}. You should have received a rate confirmation email for it from {TMS company}, and
it isn't confirmed yet. If you've already confirmed it, please ignore this call."
She answers shipment questions from the request (reference #, container #, MBOL, commodity, lane,
weight, rate). Rate changes, charges or anything she doesn't have: "I'm only calling with an alert…
please reach out to {broker} directly." Didn't get the email: check with the TMS company or spam, or
contact the broker. Every spoken value is built in `src/server/callVariables.ts`; the wording is in
`src/assistant/prompt.ts`. We say "shipment", never "load".

**Closing lines.** Everly records the outcome with a tool and says nothing herself; the server then
speaks the closing ("Thank you for your time. Have a great day." / for a wrong number "I'm sorry about
that. Thank you, and have a good day.") and ends the call through Vapi Live Call Control
(`call.monitor.controlUrl`, saved on the attempt at dial time; `src/vapi/callControl.ts`). If that
fails, the tool result gives her the exact line to say before `endCall`. Every tool has a silent
start message, so Vapi's default "This will just take a sec." filler is never spoken.

**Phone menus (IVR)**, like Agent 3: `dtmf` (Vapi's keypad tool), `reportIvrStep` after each key press,
`reportIvrFailure` when no option fits / dead end / loop; the server then hangs up silently. Limits:
4 menu levels, 6 key presses, same menu 3 times = loop. The server counts levels itself and treats
step reports less than 8 s apart as one menu (the model sometimes reports menu pieces it heard, not
keys it pressed). The keys sent to MDR (`ivr_keys_pressed`) come from Vapi's call log at the end, not
from the reports.

## Testing locally

Test changes with live calls before deploying to staging:

1. Run a local MongoDB and a fake MDR API (answers `/responded` with `should_call: true`, accepts
   `call-result`), and expose the server with a tunnel (e.g. ngrok).
2. Start the server with env overrides only (no code changes): `MONGODB_URI` (local DB),
   `MDR_API_BASE_URL` (fake MDR), `ORCHESTRATION_WEBHOOK_URL` (tunnel URL + `/vapi/tool-calls`),
   `DISPATCH_CRON_ENABLED=false`.
3. Point the assistant at the tunnel: `ORCHESTRATION_WEBHOOK_URL=<tunnel>/vapi/tool-calls npm run assistant:create`.
4. POST a sample payload to `/webhooks/mdr/capture?source=test` with your own phone in `carrier.phone`.
   For phone menus, use the Vapi number with the "IVR Test Menu (simulator)" assistant.
5. When done, deploy to staging and run `npm run assistant:create` there, which points the assistant
   back at the staging URL.
