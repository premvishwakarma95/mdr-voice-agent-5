/**
 * Creates (or updates, if EVERLY_ASSISTANT_ID is set) the Agent 5 assistant in Vapi.
 *
 * Usage:
 *   npm run assistant:create
 *
 * Every setting below (LLM, voice/TTS, transcriber/STT, voicemail detection,
 * hooks, speaking plans, timeouts, recording) is copied as-is from Agent 2's
 * live staging assistant (verified against Vapi on 2026-11-04) — see Agent 2's
 * src/assistant/create.ts for the full history/reasoning behind each value.
 * Only the prompt (prompt.ts) and tools (tools.ts) differ for Agent 5, plus
 * these changes (2026-12-04, MDR's transcripts + IVR):
 *  - opening like Agent 3: "Hello." spoken first (assistant-speaks-first, caller
 *    can interrupt it), so a phone menu can be heard before the introduction;
 *  - voicemail detection = Agent 3's ("google", later and fewer checks) — the
 *    "vapi" detector took "this call is now being recorded" for a voicemail;
 *  - endCallMessage "Have a great day." (closing lines in prompt.ts don't say it);
 *  - Vapi's AI summary turned on with MDR-style instructions → call_summary.
 *
 * After running, re-read the assistant from Vapi (GET /assistant/<id>) and
 * check name, server.url and every tool's server.url — Agent 2's server once
 * silently failed to apply a change on the first attempt.
 */
import { vapi, VapiError } from "../vapi/client.js";
import { END_CALL_MESSAGE, FIRST_MESSAGE, SUMMARY_PROMPT, VOICEMAIL_MESSAGE, SYSTEM_PROMPT } from "./prompt.js";
import { TOOLS, serverConfig } from "./tools.js";

const assistantPayload = {
  // Dashboard label only — never spoken on calls.
  name: process.env.AGENT_NAME ?? "Agent 5",
  firstMessage: FIRST_MESSAGE,
  firstMessageMode: "assistant-speaks-first",
  // Agent 3: a person who says "Hello" at the same moment as our "Hello." is heard.
  firstMessageInterruptionsEnabled: true,
  // Agent 5 differs from Agent 4 here only: the carrier may read the rate
  // confirmation while Everly holds, so silence is allowed longer (180 s vs
  // 60 s) and the nudge is hold-friendly and fires every 45 s instead of once.
  silenceTimeoutSeconds: 180,
  hooks: [
    {
      on: "customer.speech.timeout",
      options: { timeoutSeconds: 45, triggerMaxCount: 3, triggerResetMode: "onUserSpeech" },
      do: [{ type: "say", exact: "I'm still here — take your time." }],
    },
  ],
  voicemailMessage: VOICEMAIL_MESSAGE,
  // Agent 3's settings (2026-10-30): "google" judges the words, so a phone
  // saying "this call is now being recorded" or a late "Hello?" isn't taken
  // for a voicemail greeting.
  voicemailDetection: {
    provider: "google",
    backoffPlan: { maxRetries: 3, startAtSeconds: 6, frequencySeconds: 5 },
    beepMaxAwaitSeconds: 20,
  },
  // LLM
  model: {
    provider: "openai",
    model: "gpt-4.1",
    temperature: 0.4,
    messages: [{ role: "system", content: SYSTEM_PROMPT }],
    tools: TOOLS,
  },
  // TTS
  voice: {
    provider: "11labs",
    voiceId: "gE0owC0H9C8SzfDyIUtB",
    model: "eleven_v3",
    speed: 1.0,
    stability: 0.3,
    similarityBoost: 0.8,
    style: 0.65,
  },
  // STT
  transcriber: {
    provider: "deepgram",
    model: "nova-3",
    language: "en",
  },
  startSpeakingPlan: {
    waitSeconds: 0.8,
    smartEndpointingPlan: { provider: "vapi" },
  },
  stopSpeakingPlan: {
    numWords: 2,
    voiceSeconds: 0.2,
    backoffSeconds: 1,
  },
  endCallMessage: END_CALL_MESSAGE,
  maxDurationSeconds: 900,
  // Explicitly [] (not omitted) — Vapi's PATCH leaves omitted fields unchanged.
  endCallPhrases: [],
  artifactPlan: {
    recordingEnabled: true,
    transcriptPlan: { enabled: true },
  },
  // AI summary in MDR's call_summary style (used for calls where Everly spoke
  // with someone; fixed text otherwise — see callOutcome.ts).
  analysisPlan: {
    summaryPlan: {
      enabled: true,
      messages: [
        { role: "system", content: SUMMARY_PROMPT },
        {
          role: "user",
          content: "Here is the transcript:\n\n{{transcript}}\n\nHere is the ended reason of the call:\n\n{{endedReason}}\n\n",
        },
      ],
    },
    successEvaluationPlan: { enabled: false },
  },
  // Includes server.secret when VAPI_SERVER_SECRET is set (checked in index.ts).
  server: serverConfig(),
  serverMessages: ["end-of-call-report", "status-update"],
};

async function main() {
  const existingId = process.env.EVERLY_ASSISTANT_ID;

  try {
    if (existingId) {
      const updated = await vapi.patch<{ id: string }>(`/assistant/${existingId}`, assistantPayload);
      console.log(`Updated existing Agent 5 assistant: ${updated.id}`);
    } else {
      const created = await vapi.post<{ id: string }>("/assistant", assistantPayload);
      console.log(`Created Agent 5 assistant: ${created.id}`);
      console.log(`Add this to .env: EVERLY_ASSISTANT_ID=${created.id}`);
    }
  } catch (err) {
    if (err instanceof VapiError) {
      console.error(`Vapi rejected the assistant payload (status ${err.status}):`);
      console.error(JSON.stringify(err.body, null, 2));
      process.exitCode = 1;
      return;
    }
    throw err;
  }
}

main();
