import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fauxProvider } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { renderContextSummary, renderStatus } = await jiti.import("./commands/rendering.ts");
const { PiExtensionAdapter } = await jiti.import("./extension-adapter.ts");

test("renderContextSummary and renderStatus format empty and populated context summaries", () => {
  const emptyText = renderContextSummary(undefined);
  assert.match(emptyText, /none yet in this running session/);

  const summary = {
    capturedAt: "2026-11-25T12:00:00.000Z",
    turnId: "turn-42",
    turnStatus: "success",
    outcome: "generated",
    requestedStrategy: "compact",
    strategy: "compact",
    suggestionPreview: "Run npm test",
    provider: "CPA GPT",
    model: "gpt-5.6-luna",
    thinkingLevel: "max",
    latencyMs: 320,
    promptChars: 2450,
    layer1: {
      currentUserPromptPreview: "Fix ChatInput context",
      currentUserPromptChars: 21,
      latestAssistantTurnPreview: "Updated ChatInput.tsx. Run tests?",
      latestAssistantTurnChars: 33,
      unresolvedQuestions: ["Run tests?"],
      toolSignalsCount: 1,
      toolSignals: ["edit(components/ChatInput.tsx)"],
      touchedFiles: ["components/ChatInput.tsx"],
      hasAbortContext: false,
    },
    layer2: {
      recentTurnsCount: 2,
      recentTurnsPreview: [
        { userPreview: "prev user", assistantPreview: "prev assistant" },
      ],
      earlierUserPromptsCount: 1,
      earlierUserPromptsPreview: ["initial anchor"],
      recentChangedCount: 1,
      hasCustomInstruction: false,
    },
    layer3: {
      hasSeed: true,
      seedGeneratedAt: "2026-11-25T00:00:00.000Z",
      seedSourceCommit: "abc123",
      backgroundChars: 980,
      totalSeedKeyFiles: 32,
      selectedKeyFiles: [
        { path: "components/ChatInput.tsx", category: "architecture", score: 150, matchReasons: ["touched_exact", "mentioned_file"] },
      ],
      omittedSeedOpenQuestionsCount: 10,
    },
    diagnostics: {
      provider: "CPA GPT",
      model: "gpt-5.6-luna",
      stopReason: "stop",
      contentBlockTypes: ["thinking", "text"],
      textBlockCount: 1,
      textChars: 12,
      thinkingBlockCount: 1,
      thinkingChars: 80,
      toolCallBlockCount: 0,
    },
    reasoningTokens: 42,
  };

  const rendered = renderContextSummary(summary);
  assert.match(rendered, /Suggester last context/);
  assert.match(rendered, /outcome: generated/);
  assert.match(rendered, /Layer 1 \(Current Turn\):/);
  assert.match(rendered, /Layer 2 \(Recent Conversation\):/);
  assert.match(rendered, /Layer 3 \(Project Background\):/);
  assert.match(rendered, /selectedKeyFiles \(1\/32\):/);
  assert.match(rendered, /components\/ChatInput\.tsx \[architecture\] score=150 \(touched_exact, mentioned_file\)/);
  assert.match(rendered, /omitted seed openQuestions: 10/);
  assert.match(rendered, /reasoningTokens=42/);

  const statusWithoutSummary = renderStatus(null, {
    steeringHistory: [],
    suggestionUsage: { calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, costTotal: 0 },
    seederUsage: { calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, costTotal: 0 },
  }, {
    schemaVersion: 8,
    suggestion: {
      customInstruction: "", displayMode: "ghost", strategy: "compact",
      transcriptMaxContextPercent: 70, transcriptMaxMessages: 120, transcriptMaxChars: 120000, transcriptRolloutPercent: 100,
    },
    inference: { seederModel: "session-default", suggesterModel: "session-default", seederThinking: "session-default", suggesterThinking: "session-default" },
  });
  assert.match(statusWithoutSummary, /last context: \(none yet in this running session; use \/suggester context after a turn\)/);

  const statusWithSummary = renderStatus(null, {
    steeringHistory: [],
    suggestionUsage: { calls: 1, inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 15, costTotal: 0 },
    seederUsage: { calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, costTotal: 0 },
  }, {
    schemaVersion: 8,
    suggestion: {
      customInstruction: "", displayMode: "ghost", strategy: "compact",
      transcriptMaxContextPercent: 70, transcriptMaxMessages: 120, transcriptMaxChars: 120000, transcriptRolloutPercent: 100,
    },
    inference: { seederModel: "session-default", suggesterModel: "session-default", seederThinking: "session-default", suggesterThinking: "session-default" },
  }, undefined, "default", "events.ndjson", summary);
  assert.match(statusWithSummary, /last context: outcome=generated, recentTurns=2, earlierPrompts=1, keyFiles=1\/32 \(use \/suggester context\)/);
});

test("PiExtensionAdapter routes /suggester context without adding extra top-level commands", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "suggester-context-command-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const faux = fauxProvider({ models: [{ id: "suggester-fixture" }] });
  const modelRuntime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory();
  let contextCalls = 0;
  let statusCalls = 0;
  const wiring = {
    onSessionStart: async () => {},
    onSessionShutdown: async () => {},
    onAgentEnd: async () => {},
    onUserSubmit: async () => {},
    onReseedCommand: async () => {},
    onStatusCommand: async () => { statusCalls += 1; },
    onContextCommand: async () => { contextCalls += 1; },
    onModelCommand: async () => {},
    onThinkingCommand: async () => {},
    onConfigCommand: async () => {},
    onInstructionCommand: async () => {},
    onVariantCommand: async () => {},
    onAbCommand: async () => {},
    onSettingsUiCommand: async () => {},
    onSeedTraceCommand: async () => {},
  };
  const resourceLoader = new DefaultResourceLoader({
    cwd: root, agentDir: root, settingsManager, noExtensions: true,
    noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    extensionFactories: [{ name: "suggester-fixture", factory: (pi) => new PiExtensionAdapter(pi, wiring).register() }],
  });
  await resourceLoader.reload();
  const ext = resourceLoader.getExtensions().extensions[0];
  assert.deepEqual([...ext.commands.keys()].sort(), ["suggester", "suggesterSettings"]);
  const { session } = await createAgentSession({
    cwd: root, agentDir: root, modelRuntime, model: faux.getModel("suggester-fixture"),
    sessionManager: SessionManager.inMemory(root), settingsManager, resourceLoader,
  });
  t.after(() => session.dispose());
  await session.bindExtensions({ mode: "interactive", uiContext: {} });

  const command = ext.commands.get("suggester");
  await command.handler("context", { hasUI: true });
  await command.handler("status", { hasUI: true });
  assert.equal(contextCalls, 1);
  assert.equal(statusCalls, 1);
});
