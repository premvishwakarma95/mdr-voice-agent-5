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
5. Follow-ups (no answer, voicemail, dropped, callback) come from the cron: 2nd call +1 h, 3rd +2 h, 4th next business morning.

Outcome → MDR `call_status`: accepted → `SHIPMENT_ACCEPTED`, declined → `SHIPMENT_DECLINED`, callback →
`FOLLOW_UP_REQUIRED`, wrong number → `WRONG_CONTACT`, `NO_ANSWER`, `LEFT_VOICEMAIL`, otherwise `CALL_DROPPED`.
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

## Status

- `src/assistant/prompt.ts`, the first message and voicemail in `src/server/callVariables.ts` are
  **placeholders** — replace them with the client's transcript.
