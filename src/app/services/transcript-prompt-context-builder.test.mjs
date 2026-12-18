import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { TranscriptPromptContextBuilder } = await jiti.import("./transcript-prompt-context-builder.ts");

function config(maxMessages, maxChars) {
  return {
    suggestion: {
      transcriptMaxMessages: maxMessages,
      transcriptMaxChars: maxChars,
      customInstruction: "",
      noSuggestionToken: "[no suggestion]",
      maxSuggestionChars: 200,
    },
    steering: { maxChangedExamples: 3 },
  };
}

function user(text) {
  return { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
}

function assistant(text) {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "fixture",
    provider: "fixture",
    model: "fixture",
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } },
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

test("transcript steering keeps the newest messages within both configured limits", () => {
  const provider = { getActiveTranscript: () => ({
    systemPrompt: "system",
    messages: [user("old message"), assistant("old answer"), user("latest user"), assistant("latest answer")],
    contextUsagePercent: 10,
    sessionId: "session",
  }) };
  const builder = new TranscriptPromptContextBuilder(config(2, 20), provider);
  const context = builder.build(null, { recentChanged: [] });

  assert.equal(context.transcriptMessageCount, 2);
  assert.ok(context.transcriptCharCount <= 20);
  assert.match(JSON.stringify(context.transcriptMessages), /latest/);
  assert.doesNotMatch(JSON.stringify(context.transcriptMessages), /old message/);
});

test("transcript steering omits images before applying the character budget", () => {
  const messages = [{
    role: "user",
    content: [
      { type: "image", data: "x".repeat(100_000), mimeType: "image/png" },
      { type: "text", text: "describe this" },
    ],
    timestamp: Date.now(),
  }];
  const provider = { getActiveTranscript: () => ({ systemPrompt: "system", messages, sessionId: "session" }) };
  const context = new TranscriptPromptContextBuilder(config(10, 200), provider).build(null, { recentChanged: [] });

  assert.equal(context.transcriptMessageCount, 1);
  assert.ok(context.transcriptCharCount <= 200);
  assert.equal(context.transcriptMessages[0].content.some((block) => block.type === "image"), false);
});
