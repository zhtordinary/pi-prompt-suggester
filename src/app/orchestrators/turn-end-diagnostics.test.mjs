import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const CLAUDE_BRIDGE_STREAM_SIMPLE_KEY = Symbol.for("claude-bridge:activeStreamSimple");
const { PromptContextBuilder } = await jiti.import("../../app/services/prompt-context-builder.ts");
const { SuggestionEngine } = await jiti.import("../../app/services/suggestion-engine.ts");
const { TurnEndOrchestrator } = await jiti.import("./turn-end.ts");
const { PiModelClient } = await jiti.import("../../infra/model/pi-model-client.ts");
const { NdjsonEventLog } = await jiti.import("../../infra/logging/ndjson-event-log.ts");

const config = {
  schemaVersion: 8,
  seed: { maxDiffChars: 3000 },
  reseed: { enabled: true, checkAfterEveryTurn: false, turnCheckInterval: 0 },
  suggestion: {
    noSuggestionToken: "[no suggestion]", customInstruction: "", fastPathContinueOnError: true,
    displayMode: "ghost", ghostAcceptKeys: ["space"], maxAssistantTurnChars: 100000,
    maxRecentUserPrompts: 20, maxRecentUserPromptChars: 500, maxToolSignals: 8,
    maxToolSignalChars: 240, maxTouchedFiles: 8, maxUnresolvedQuestions: 6,
    maxAbortContextChars: 280, maxSuggestionChars: 200, prefillOnlyWhenEditorEmpty: true,
    showUsageInPanel: true, showPanelStatus: true, strategy: "compact",
    transcriptMaxContextPercent: 70, transcriptMaxMessages: 120, transcriptMaxChars: 120000,
    transcriptRolloutPercent: 100,
  },
  steering: { historyWindow: 20, acceptedThreshold: 0.82, maxChangedExamples: 3 },
  logging: { level: "info" },
  inference: { seederModel: "session-default", suggesterModel: "session-default", seederThinking: "session-default", suggesterThinking: "session-default" },
};

const turn = (status = "success") => ({
  turnId: `turn-${status}`, sourceLeafId: "leaf", assistantText: "assistant reply", assistantUsage: undefined,
  status, occurredAt: new Date().toISOString(), currentUserPrompt: "current question", recentUserPrompts: [], recentTurns: [],
  toolSignals: [], touchedFiles: [], unresolvedQuestions: [],
});

const diagnostics = (overrides = {}) => ({
  provider: "fixture", model: "fixture-model", responseModel: "fixture-response", providerApi: "fixture-api",
  stopReason: "stop", rawStopReason: "native-stop", contentBlockTypes: ["thinking", "text"], textBlockCount: 1,
  textChars: 8, thinkingBlockCount: 1, thinkingChars: 14, toolCallBlockCount: 0, ...overrides,
});

function engineFor(result, engineConfig = config) {
  return new SuggestionEngine({
    config: engineConfig,
    promptContextBuilder: new PromptContextBuilder(config),
    modelClient: { generateSuggestion: async () => (result instanceof Error ? Promise.reject(result) : result) },
  });
}

const cases = [
  ["explicit_no_suggestion", { text: "[no suggestion]", diagnostics: diagnostics({ thinkingBlockCount: 0, thinkingChars: 0, contentBlockTypes: ["text"], stopReason: "stop" }) }],
  ["provider_incompatible", { text: "", noSuggestionReason: "provider_incompatible", diagnostics: diagnostics({ providerApi: "unsupported", thinkingBlockCount: 0, thinkingChars: 0, contentBlockTypes: [], stopReason: "unsupported" }) }],
  ["request_error", { text: "", diagnostics: diagnostics({ thinkingBlockCount: 0, thinkingChars: 0, contentBlockTypes: [], stopReason: "error", errorMessage: "503 upstream" }) }],
  ["aborted", Object.assign(new Error("Model request aborted"), { name: "AbortError" })],
  ["thinking_only_truncated", { text: "", diagnostics: diagnostics({ contentBlockTypes: ["thinking"], textBlockCount: 0, textChars: 0, stopReason: "length" }) }],
  ["thinking_only_stopped", { text: "", diagnostics: diagnostics({ contentBlockTypes: ["thinking"], textBlockCount: 0, textChars: 0, stopReason: "stop" }) }],
  ["empty_content", { text: "", diagnostics: diagnostics({ contentBlockTypes: [], textBlockCount: 0, textChars: 0, thinkingBlockCount: 0, thinkingChars: 0, stopReason: "stop" }) }],
];

test("SuggestionEngine distinguishes all seven empty-suggestion reasons", async () => {
  for (const [expected, response] of cases) {
    const result = await engineFor(response).suggest(turn(), null, { recentChanged: [] });
    assert.equal(result.kind, "no_suggestion", expected);
    assert.equal(result.metadata.noSuggestionReason, expected, expected);
    assert.ok(result.metadata.responseDiagnostics, expected);
  }
});

test("PiModelClient returns response diagnostics and reasoning usage without leaking credentials", async () => {
  const previous = globalThis[CLAUDE_BRIDGE_STREAM_SIMPLE_KEY];
  globalThis[CLAUDE_BRIDGE_STREAM_SIMPLE_KEY] = () => ({ result: async () => ({
    api: "claude-bridge", provider: "fixture", model: "fixture-model", responseModel: "fixture-response",
    stopReason: "stop", rawStopReason: "native-stop", errorMessage: "Authorization: Bearer sk-secret-value prompt: full prompt text",
    content: [{ type: "thinking", thinking: "internal thought" }, { type: "text", text: "visible" }, { type: "toolCall", name: "read", arguments: {} }],
    usage: { input: 2, output: 10, reasoning: 7, cacheRead: 1, cacheWrite: 0, totalTokens: 13, cost: { total: 0 } },
  }) });
  try {
    const model = { api: "claude-bridge", provider: "fixture", id: "fixture-model" };
    const runtime = { getContext: () => ({ model, thinkingLevel: "off", modelRegistry: { getAll: () => [model], getApiKeyAndHeaders: async () => ({ ok: true }) } }) };
    const context = new PromptContextBuilder(config).build(turn(), null, { recentChanged: [] });
    const result = await new PiModelClient(runtime, undefined, process.cwd()).generateSuggestion(context);
    assert.equal(result.text, "visible");
    assert.equal(result.usage.reasoningTokens, 7);
    assert.deepEqual(result.diagnostics.contentBlockTypes, ["thinking", "text", "toolCall"]);
    assert.equal(result.diagnostics.textBlockCount, 1);
    assert.equal(result.diagnostics.textChars, 7);
    assert.equal(result.diagnostics.thinkingBlockCount, 1);
    assert.equal(result.diagnostics.thinkingChars, 16);
    assert.equal(result.diagnostics.toolCallBlockCount, 1);
    assert.equal(result.diagnostics.responseModel, "fixture-response");
    assert.equal(result.diagnostics.providerApi, "claude-bridge");
    assert.equal(result.diagnostics.errorMessage, "Authorization: Bearer [redacted] prompt: [redacted]");
    assert.doesNotMatch(result.diagnostics.errorMessage, /full prompt text|sk-secret-value/);
  } finally {
    if (previous === undefined) delete globalThis[CLAUDE_BRIDGE_STREAM_SIMPLE_KEY];
    else globalThis[CLAUDE_BRIDGE_STREAM_SIMPLE_KEY] = previous;
  }
});

function makeState(steeringHistory = []) {
  return {
    stateVersion: 9, steeringHistory, suggestionUsage: { calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, costTotal: 0 },
    seederUsage: { calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, costTotal: 0 },
    turnsSinceLastStalenessCheck: 0,
  };
}

function completionResponse(overrides = {}) {
  return {
    api: "claude-bridge", provider: "fixture-provider", model: "fixture-model", responseModel: "fixture-response-model",
    stopReason: "stop", rawStopReason: "native-stop", content: [{ type: "text", text: "generated prompt" }],
    usage: { input: 2, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 5, reasoning: 7, cost: { total: 0 } },
    ...overrides,
  };
}

async function runRealOrchestrator({ response, error, model = { api: "claude-bridge", provider: "fixture-provider", id: "fixture-model" }, currentTurn = turn("success") }) {
  const root = await mkdtemp(join(tmpdir(), "suggester-real-diagnostics-"));
  const eventLog = new NdjsonEventLog(join(root, "events.ndjson"));
  const entries = [];
  const pendingWrites = [];
  const logger = {
    info: (message, meta) => {
      entries.push({ message, meta });
      pendingWrites.push(eventLog.append({ at: new Date().toISOString(), level: "info", message, meta }));
    },
    debug() {}, warn() {}, error() {},
  };
  const previousBridge = globalThis[CLAUDE_BRIDGE_STREAM_SIMPLE_KEY];
  if (response !== undefined || error !== undefined) {
    globalThis[CLAUDE_BRIDGE_STREAM_SIMPLE_KEY] = () => ({
      result: async () => {
        if (error) throw error;
        return response;
      },
    });
  } else {
    delete globalThis[CLAUDE_BRIDGE_STREAM_SIMPLE_KEY];
  }
  try {
    const runtime = {
      getContext: () => ({
        model,
        thinkingLevel: "off",
        modelRegistry: { getAll: () => [model], getApiKeyAndHeaders: async () => ({ ok: true }) },
      }),
    };
    const state = makeState();
    const stateStore = { load: async () => state, recordUsage: async () => {}, save: async (next) => Object.assign(state, next) };
    const sink = { shown: [], cleared: 0, showSuggestion: async (text) => sink.shown.push(text), clearSuggestion: async () => { sink.cleared += 1; }, setUsage: async () => {} };
    const orchestrator = new TurnEndOrchestrator({
      config, seedStore: { load: async () => null }, stateStore, stalenessChecker: { check: async () => ({ stale: false }) },
      reseedRunner: { trigger: async () => {} }, suggestionEngine: new SuggestionEngine({
        config, promptContextBuilder: new PromptContextBuilder(config), modelClient: new PiModelClient(runtime, logger, process.cwd()),
      }), suggestionSink: sink, logger, checkForStaleness: false,
    });
    await orchestrator.handle(currentTurn);
    await Promise.all(pendingWrites);
    const logged = await eventLog.readRecent(100);
    return { entries, logged, sink };
  } finally {
    if (previousBridge === undefined) delete globalThis[CLAUDE_BRIDGE_STREAM_SIMPLE_KEY];
    else globalThis[CLAUDE_BRIDGE_STREAM_SIMPLE_KEY] = previousBridge;
    await rm(root, { recursive: true, force: true });
  }
}

test("TurnEndOrchestrator logs all seven no-suggestion reasons through real PiModelClient and NdjsonEventLog", async () => {
  const unsupportedModel = { api: "unregistered-fixture-api", provider: "fixture-provider", id: "unsupported-model" };
  const requestError = new Error("request failed Authorization: Bearer sk-request-secret prompt: full prompt text");
  const scenarios = [
    {
      expected: "explicit_no_suggestion",
      response: completionResponse({ content: [{ type: "text", text: "[no suggestion]" }], usage: { input: 2, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 3, reasoning: 11, cost: { total: 0 } } }),
    },
    {
      expected: "provider_incompatible",
      model: unsupportedModel,
    },
    {
      expected: "request_error",
      response: completionResponse({
        content: [], stopReason: "error", rawStopReason: "native-error",
        errorMessage: "Authorization: Bearer sk-response-secret prompt: full prompt text",
        usage: { input: 2, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 3, reasoning: 12, cost: { total: 0 } },
      }),
    },
    { expected: "request_error", error: requestError },
    {
      expected: "aborted",
      response: completionResponse({
        content: [], stopReason: "aborted", rawStopReason: "native-aborted",
        usage: { input: 2, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 3, reasoning: 13, cost: { total: 0 } },
      }),
    },
    {
      expected: "thinking_only_truncated",
      response: completionResponse({
        content: [{ type: "thinking", thinking: "truncated private reasoning" }], stopReason: "length", rawStopReason: "native-length",
        usage: { input: 2, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 3, reasoning: 14, cost: { total: 0 } },
      }),
    },
    {
      expected: "thinking_only_stopped",
      response: completionResponse({
        content: [{ type: "thinking", thinking: "stopped private reasoning" }], stopReason: "stop", rawStopReason: "native-stop",
        usage: { input: 2, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 3, reasoning: 15, cost: { total: 0 } },
      }),
    },
    {
      expected: "empty_content",
      response: completionResponse({
        content: [], stopReason: "stop", rawStopReason: "native-stop",
        usage: { input: 2, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 3, reasoning: 16, cost: { total: 0 } },
      }),
    },
  ];
  const observed = [];
  for (const scenario of scenarios) {
    const result = await runRealOrchestrator(scenario);
    const none = result.logged.find((entry) => entry.message === "suggestion.none");
    assert.ok(none, `missing suggestion.none for ${scenario.expected}`);
    assert.equal(none.meta.noSuggestionReason, scenario.expected);
    assert.ok(none.meta.responseDiagnostics, `missing diagnostics for ${scenario.expected}`);
    observed.push(none.meta.noSuggestionReason);
    assert.doesNotMatch(JSON.stringify(result.logged), /sk-(?:request|response)-secret|full prompt text/);
    if (scenario.response) assert.equal(typeof none.meta.reasoningTokens, "number");
    else assert.equal(none.meta.reasoningTokens, undefined);
  }
  assert.deepEqual([...new Set(observed)].sort(), [
    "aborted", "empty_content", "explicit_no_suggestion", "provider_incompatible", "request_error",
    "thinking_only_stopped", "thinking_only_truncated",
  ]);
});

test("TurnEndOrchestrator persists real model diagnostics and reasoningTokens in NdjsonEventLog", async () => {
  const normalText = "generated next prompt";
  const normalThinking = "internal thought";
  const stoppedThinking = ["first private block", "second private block"];
  const unsupportedModel = { api: "unregistered-fixture-api", provider: "fixture-provider", id: "unsupported-model" };
  const scenarios = [
    {
      name: "normal",
      event: "suggestion.generated",
      response: completionResponse({
        responseModel: "fixture-response-v2",
        content: [
          { type: "thinking", thinking: normalThinking },
          { type: "text", text: normalText },
          { type: "toolCall", name: "read", arguments: { path: "src/example.ts" } },
        ],
        usage: { input: 2, output: 4, cacheRead: 1, cacheWrite: 0, totalTokens: 7, reasoning: 21, cost: { total: 0 } },
      }),
      reasoningTokens: 21,
      diagnostics: {
        provider: "fixture-provider", model: "fixture-model", responseModel: "fixture-response-v2", providerApi: "claude-bridge",
        stopReason: "stop", rawStopReason: "native-stop", contentBlockTypes: ["thinking", "text", "toolCall"],
        textBlockCount: 1, textChars: normalText.length, thinkingBlockCount: 1, thinkingChars: normalThinking.length, toolCallBlockCount: 1,
      },
    },
    {
      name: "thinking-only length",
      event: "suggestion.none",
      response: completionResponse({
        content: [{ type: "thinking", thinking: "truncated internal reasoning" }], stopReason: "length", rawStopReason: "native-length",
        usage: { input: 2, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 3, reasoning: 22, cost: { total: 0 } },
      }),
      reasoningTokens: 22,
      noSuggestionReason: "thinking_only_truncated",
      diagnostics: {
        provider: "fixture-provider", model: "fixture-model", responseModel: "fixture-response-model", providerApi: "claude-bridge",
        stopReason: "length", rawStopReason: "native-length", contentBlockTypes: ["thinking"], textBlockCount: 0, textChars: 0,
        thinkingBlockCount: 1, thinkingChars: "truncated internal reasoning".length, toolCallBlockCount: 0,
      },
    },
    {
      name: "thinking-only stop",
      event: "suggestion.none",
      response: completionResponse({
        content: stoppedThinking.map((thinking) => ({ type: "thinking", thinking })), stopReason: "stop", rawStopReason: "native-stop",
        usage: { input: 2, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 3, reasoning: 23, cost: { total: 0 } },
      }),
      reasoningTokens: 23,
      noSuggestionReason: "thinking_only_stopped",
      diagnostics: {
        provider: "fixture-provider", model: "fixture-model", responseModel: "fixture-response-model", providerApi: "claude-bridge",
        stopReason: "stop", rawStopReason: "native-stop", contentBlockTypes: ["thinking"], textBlockCount: 0, textChars: 0,
        thinkingBlockCount: 2, thinkingChars: stoppedThinking.join("").length, toolCallBlockCount: 0,
      },
    },
    {
      name: "error response",
      event: "suggestion.none",
      response: completionResponse({
        content: [], stopReason: "error", rawStopReason: "native-error",
        errorMessage: "Authorization: Bearer sk-error-secret prompt: full prompt text",
        usage: { input: 2, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 3, reasoning: 24, cost: { total: 0 } },
      }),
      reasoningTokens: 24,
      noSuggestionReason: "request_error",
      diagnostics: {
        provider: "fixture-provider", model: "fixture-model", responseModel: "fixture-response-model", providerApi: "claude-bridge",
        stopReason: "error", rawStopReason: "native-error", errorMessage: "Authorization: Bearer [redacted] prompt: [redacted]",
        contentBlockTypes: [], textBlockCount: 0, textChars: 0, thinkingBlockCount: 0, thinkingChars: 0, toolCallBlockCount: 0,
      },
    },
    {
      name: "aborted response",
      event: "suggestion.none",
      response: completionResponse({
        content: [], stopReason: "aborted", rawStopReason: "native-aborted",
        usage: { input: 2, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 3, reasoning: 25, cost: { total: 0 } },
      }),
      reasoningTokens: 25,
      noSuggestionReason: "aborted",
      diagnostics: {
        provider: "fixture-provider", model: "fixture-model", responseModel: "fixture-response-model", providerApi: "claude-bridge",
        stopReason: "aborted", rawStopReason: "native-aborted", contentBlockTypes: [], textBlockCount: 0, textChars: 0,
        thinkingBlockCount: 0, thinkingChars: 0, toolCallBlockCount: 0,
      },
    },
    {
      name: "provider incompatible",
      event: "suggestion.none",
      model: unsupportedModel,
      noSuggestionReason: "provider_incompatible",
      diagnostics: {
        provider: "fixture-provider", model: "unsupported-model", providerApi: "unregistered-fixture-api", stopReason: "unsupported",
        errorMessage: "Prompt suggester skipped a suggestion because provider 'unregistered-fixture-api' is not directly compatible with this extension. Set an explicit supported suggester model or switch the session to a supported provider.",
        contentBlockTypes: [], textBlockCount: 0, textChars: 0, thinkingBlockCount: 0, thinkingChars: 0, toolCallBlockCount: 0,
      },
    },
  ];

  for (const scenario of scenarios) {
    const result = await runRealOrchestrator(scenario);
    const event = result.logged.find((entry) => entry.message === scenario.event);
    assert.ok(event, `missing ${scenario.event} for ${scenario.name}`);
    assert.equal(event.meta.reasoningTokens, scenario.reasoningTokens);
    if (scenario.noSuggestionReason) assert.equal(event.meta.noSuggestionReason, scenario.noSuggestionReason);
    assert.deepEqual(event.meta.responseDiagnostics, scenario.diagnostics, scenario.name);
    assert.doesNotMatch(JSON.stringify(result.logged), /sk-(?:error|request|response)-secret|full prompt text/);
  }
});

async function runOrchestrator(result, currentTurn = turn(), steeringHistory = [], orchestratorConfig = config) {
  const entries = [];
  const eventLog = new NdjsonEventLog(join(await mkdtemp(join(tmpdir(), "suggester-diagnostics-log-")), "events.ndjson"));
  const logger = {
    info: (message, meta) => { entries.push({ message, meta }); void eventLog.append({ at: new Date().toISOString(), level: "info", message, meta }); },
    debug() {}, warn() {}, error() {},
  };
  const state = makeState(steeringHistory);
  const stateStore = { load: async () => state, recordUsage: async () => {}, save: async (next) => Object.assign(state, next) };
  const sink = { shown: [], cleared: 0, statuses: [], showSuggestion: async (text) => sink.shown.push(text), clearSuggestion: async () => { sink.cleared += 1; }, setGenerationStatus: async (status) => sink.statuses.push(status), setUsage: async () => {} };
  const orchestrator = new TurnEndOrchestrator({
    config: orchestratorConfig, seedStore: { load: async () => null }, stateStore, stalenessChecker: { check: async () => ({ stale: false }) },
    reseedRunner: { trigger: async () => {} }, suggestionEngine: engineFor(result, orchestratorConfig), suggestionSink: sink, logger, checkForStaleness: false,
  });
  await orchestrator.handle(currentTurn);
  await new Promise((resolve) => setTimeout(resolve, 25));
  return { entries, sink, eventLog };
}

test("TurnEndOrchestrator exposes generation and failure status", async () => {
  const generated = await runOrchestrator({ text: "next prompt", diagnostics: diagnostics({ textChars: 11 }) });
  assert.deepEqual(generated.sink.statuses, ["generating", undefined]);

  const failed = await runOrchestrator({ text: "", diagnostics: diagnostics({ contentBlockTypes: [], textBlockCount: 0, textChars: 0, thinkingBlockCount: 0, thinkingChars: 0, stopReason: "error" }) });
  assert.deepEqual(failed.sink.statuses, ["generating", "failed"]);

  const aborted = await runOrchestrator({ text: "", diagnostics: diagnostics({ contentBlockTypes: [], textBlockCount: 0, textChars: 0, thinkingBlockCount: 0, thinkingChars: 0, stopReason: "aborted" }) });
  assert.deepEqual(aborted.sink.statuses, ["generating", "aborted"]);
});

test("TurnEndOrchestrator marks generation before a delayed model request settles", async () => {
  let release;
  let startedResolve;
  const started = new Promise((resolve) => { startedResolve = resolve; });
  const pending = new Promise((resolve) => { release = resolve; });
  const state = makeState();
  const statuses = [];
  const sink = {
    showSuggestion: async () => {},
    clearSuggestion: async () => {},
    setGenerationStatus: async (status) => statuses.push(status),
    setUsage: async () => {},
  };
  const orchestrator = new TurnEndOrchestrator({
    config,
    seedStore: { load: async () => null },
    stateStore: { load: async () => state, recordUsage: async () => {}, save: async () => {} },
    stalenessChecker: { check: async () => ({ stale: false }) },
    reseedRunner: { trigger: async () => {} },
    suggestionEngine: {
      suggest: async () => {
        startedResolve();
        await pending;
        return { kind: "suggestion", text: "next prompt", metadata: {} };
      },
    },
    suggestionSink: sink,
    logger: { info() {}, debug() {}, warn() {}, error() {} },
    checkForStaleness: false,
  });

  const handling = orchestrator.handle(turn());
  await started;
  assert.deepEqual(statuses, ["generating"]);
  release();
  await handling;
  assert.deepEqual(statuses, ["generating", undefined]);
});

test("TurnEndOrchestrator writes sanitized diagnostics and lets fast_path_continue bypass repeated rejection", async () => {
  const none = await runOrchestrator({ text: "", usage: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 3, costTotal: 0, reasoningTokens: 4 }, diagnostics: diagnostics({ errorMessage: "Bearer [redacted]", thinkingBlockCount: 0, thinkingChars: 0, contentBlockTypes: [] }) });
  const noneEntry = none.entries.find((entry) => entry.message === "suggestion.none");
  assert.equal(noneEntry.meta.noSuggestionReason, "empty_content");
  assert.equal(noneEntry.meta.reasoningTokens, 4);
  assert.equal(noneEntry.meta.responseDiagnostics.provider, "fixture");
  const logged = await none.eventLog.readRecent(10);
  assert.equal(logged.at(-1).message, "suggestion.none");
  assert.equal(logged.at(-1).meta.responseDiagnostics.errorMessage, "Bearer [redacted]");

  const generated = await runOrchestrator({ text: "next prompt", usage: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 3, costTotal: 0, reasoningTokens: 5 }, diagnostics: diagnostics({ textChars: 11, thinkingBlockCount: 0, thinkingChars: 0, contentBlockTypes: ["text"] }) });
  const generatedEntry = generated.entries.find((entry) => entry.message === "suggestion.generated");
  assert.equal(generatedEntry.meta.responseDiagnostics.textChars, 11);
  assert.equal(generatedEntry.meta.reasoningTokens, 5);

  const repeated = [{ turnId: "old", suggestedPrompt: "continue", actualUserPrompt: "redirect", classification: "changed_course", similarity: 0, timestamp: new Date().toISOString() }];
  const fast = await runOrchestrator({ text: "model should not run" }, turn("error"), repeated);
  assert.deepEqual(fast.sink.shown, ["continue"]);
  assert.equal(fast.entries.some((entry) => entry.message === "suggestion.suppressed.repeated_rejected"), false);
  assert.equal(fast.entries.some((entry) => entry.message === "suggestion.generated"), true);

  const ordinary = await runOrchestrator({ text: "continue" }, turn("success"), repeated);
  assert.deepEqual(ordinary.sink.shown, []);
  assert.equal(ordinary.entries.some((entry) => entry.message === "suggestion.suppressed.repeated_rejected"), true);

  const noFastPath = structuredClone(config);
  noFastPath.suggestion.fastPathContinueOnError = false;
  const normalAfterError = await runOrchestrator({ text: "model generated" }, turn("error"), repeated, noFastPath);
  assert.deepEqual(normalAfterError.sink.shown, ["model generated"]);
});

test("TurnEndOrchestrator emits sanitized contextSummary across outcomes and logs structural telemetry only", async () => {
  const summaries = [];
  const entries = [];
  const root = await mkdtemp(join(tmpdir(), "suggester-context-summary-"));
  const eventLog = new NdjsonEventLog(join(root, "events.ndjson"));
  const pendingWrites = [];
  const logger = {
    info: (message, meta) => {
      entries.push({ message, meta });
      pendingWrites.push(eventLog.append({ at: new Date().toISOString(), level: "info", message, meta }));
    },
    debug() {}, warn() {}, error() {},
  };
  const seed = {
    seedVersion: 3, generatedAt: "2026-11-25T00:00:00.000Z", sourceCommit: "deadbeef",
    generatorVersion: "g", seederPromptVersion: "s", suggestionPromptVersion: "p", configFingerprint: "f",
    projectIntentSummary: "Reader workbench", objectivesSummary: "Keep context sharp",
    constraintsSummary: "Protect secrets", principlesGuidelinesSummary: "Keep changes small",
    implementationStatusSummary: "Active", topObjectives: [], constraints: [],
    keyFiles: [
      { path: "components/ChatInput.tsx", hash: "h1", whyImportant: "Ghost text input component", category: "architecture" },
      { path: ".aoci/ledger.jsonl", hash: "h2", whyImportant: "Audit log", category: "principles_guidelines" },
    ],
    openQuestions: ["repo audit 1", "repo audit 2"],
  };
  const state = makeState([{ turnId: "old", suggestedPrompt: "skip me", actualUserPrompt: "else", classification: "changed_course", similarity: 0, timestamp: new Date().toISOString() }]);
  const stateStore = { load: async () => state, recordUsage: async () => {}, save: async (next) => Object.assign(state, next) };
  const sink = { shown: [], cleared: 0, showSuggestion: async (text) => sink.shown.push(text), clearSuggestion: async () => { sink.cleared += 1; }, setUsage: async () => {} };
  const resultsQueue = [
    { text: "Check ChatInput.tsx tests", diagnostics: diagnostics({ textChars: 25 }) },
    { text: "", diagnostics: diagnostics({ thinkingBlockCount: 1, thinkingChars: 10, contentBlockTypes: ["thinking"], stopReason: "length" }) },
    { text: "skip me", diagnostics: diagnostics({ textChars: 7 }) },
  ];
  const orchestrator = new TurnEndOrchestrator({
    config, seedStore: { load: async () => seed }, stateStore, stalenessChecker: { check: async () => ({ stale: false }) },
    reseedRunner: { trigger: async () => {} },
    suggestionEngine: engineFor({ text: "unused" }),
    suggestionSink: sink, logger, checkForStaleness: false,
    onContextSummary: (summary) => summaries.push(summary),
  });
  // Override engine with deterministic sequence
  orchestrator.deps.suggestionEngine = new SuggestionEngine({
    config, promptContextBuilder: new PromptContextBuilder(config),
    modelClient: { generateSuggestion: async () => resultsQueue.shift() },
  });

  try {
    const richTurn = {
      ...turn("success"),
      currentUserPrompt: "Inspect ChatInput.tsx Authorization: Bearer sk-secret-12345",
      assistantText: "Checked components/ChatInput.tsx. Should we run tests？",
      touchedFiles: ["components/ChatInput.tsx"],
      unresolvedQuestions: ["Should we run tests？"],
      recentTurns: [{ userText: "recent user", assistantText: "recent assistant" }],
      earlierUserPrompts: ["initial session goal"],
    };

    await orchestrator.handle(richTurn, 1);
    await orchestrator.handle(richTurn, 2);
    await orchestrator.handle(richTurn, 3);
    await orchestrator.handle({ ...richTurn, status: "error" }, 4);
    await Promise.all(pendingWrites);

    assert.deepEqual(summaries.map((item) => item.outcome), [
      "generated",
      "no_suggestion",
      "suppressed_repeated_rejected",
      "fast_path_continue",
    ]);
    const first = summaries[0];
    assert.equal(first.layer1.touchedFiles[0], "components/ChatInput.tsx");
    assert.doesNotMatch(first.layer1.currentUserPromptPreview, /sk-secret-12345/);
    assert.match(first.layer1.currentUserPromptPreview, /Bearer \[redacted\]/);
    assert.equal(first.layer2.recentTurnsCount, 1);
    assert.equal(first.layer2.earlierUserPromptsCount, 1);
    assert.equal(first.layer3.totalSeedKeyFiles, 2);
    assert.deepEqual(first.layer3.selectedKeyFiles.map((item) => item.path), ["components/ChatInput.tsx"]);
    assert.equal(first.layer3.omittedSeedOpenQuestionsCount, 2);
    assert.ok(first.promptChars > 0);
    assert.equal(summaries[1].noSuggestionReason, "thinking_only_truncated");
    assert.equal(summaries[3].suggestionPreview, "continue");

    const logged = await eventLog.readRecent(20);
    const genLog = logged.find((entry) => entry.message === "suggestion.generated");
    assert.deepEqual(genLog.meta.selectedKeyFiles, ["components/ChatInput.tsx"]);
    assert.equal(genLog.meta.totalSeedKeyFiles, 2);
    assert.equal(genLog.meta.omittedSeedOpenQuestionsCount, 2);
    assert.equal(genLog.meta.earlierUserPromptsCount, 1);
    assert.equal("preview" in genLog.meta, false);
    assert.equal(genLog.meta.suggestionChars, "Check ChatInput.tsx tests".length);
    const suppressedLog = logged.find((entry) => entry.message === "suggestion.suppressed.repeated_rejected");
    assert.equal("preview" in suppressedLog.meta, false);
    assert.equal(suppressedLog.meta.suggestionChars, "skip me".length);
    assert.doesNotMatch(JSON.stringify(logged), /sk-secret-12345|initial session goal|repo audit 1|Check ChatInput\.tsx tests/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("TurnEndOrchestrator does not overwrite stateStore when generationId becomes stale mid-flight", async () => {
  let currentEpoch = 1;
  const savedStates = [];
  const recordedUsage = [];
  const state = makeState();
  const stateStore = {
    load: async () => state,
    recordUsage: async (kind, usage) => { recordedUsage.push({ kind, usage }); },
    save: async (next) => { savedStates.push(next); },
  };
  const sink = { shown: [], cleared: 0, showSuggestion: async (text) => sink.shown.push(text), clearSuggestion: async () => { sink.cleared += 1; }, setUsage: async () => {} };
  const orchestrator = new TurnEndOrchestrator({
    config,
    seedStore: { load: async () => null },
    stateStore,
    stalenessChecker: { check: async () => ({ stale: false }) },
    reseedRunner: { trigger: async () => {} },
    suggestionEngine: {
      suggest: async () => {
        currentEpoch = 2;
        return {
          kind: "suggestion",
          text: "stale suggestion from epoch 1",
          usage: { inputTokens: 2, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 3, costTotal: 0.001 },
          metadata: { requestedStrategy: "compact", strategy: "compact", displayMode: "ghost" },
        };
      },
    },
    suggestionSink: sink,
    logger: { info() {}, debug() {}, warn() {}, error() {} },
    checkForStaleness: false,
    isGenerationCurrent: (generationId) => generationId === undefined || generationId === currentEpoch,
  });

  await orchestrator.handle(turn(), 1);
  assert.equal(recordedUsage.length, 1);
  assert.equal(savedStates.length, 0);
});
