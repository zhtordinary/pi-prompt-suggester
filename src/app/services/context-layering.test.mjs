import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { buildAbortedTurnContext, buildTurnContext, extractUnresolvedQuestions } = await jiti.import("./conversation-signals.ts");
const {
  DEFAULT_PROJECT_BACKGROUND_MAX_CHARS,
  DEFAULT_RECENT_ASSISTANT_TURN_MAX_CHARS,
  DEFAULT_RECENT_TURNS_MAX_CHARS,
  DEFAULT_RECENT_USER_PROMPT_MAX_CHARS,
  PromptContextBuilder,
} = await jiti.import("./prompt-context-builder.ts");
const { renderSuggestionPrompt } = await jiti.import("../../prompts/suggestion-template.ts");
const { JsonSeedStore } = await jiti.import("../../infra/storage/json-seed-store.ts");
const { FileConfigLoader } = await jiti.import("../../config/loader.ts");
const { getSuggesterStoragePaths } = await jiti.import("../../infra/storage/suggester-paths.ts");
const { normalizeOverrideConfig } = await jiti.import("../../config/schema.ts");

const config = {
  schemaVersion: 8,
  seed: { maxDiffChars: 3000 },
  reseed: { enabled: true, checkAfterEveryTurn: true, turnCheckInterval: 10 },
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

function user(text) {
  return { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
}
function assistant(content, stopReason = "stop") {
  return {
    role: "assistant", content, api: "fixture", provider: "fixture", model: "fixture",
    usage: { input: 2, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 5, cost: { total: 0 } }, stopReason,
  };
}

function completeSeed() {
  return {
    seedVersion: 3, generatedAt: "2026-11-25T00:00:00.000Z", sourceCommit: "abc123",
    generatorVersion: "generator", seederPromptVersion: "seeder", suggestionPromptVersion: "suggestion",
    configFingerprint: "fingerprint", modelId: "fixture", projectIntentSummary: `Build a reliable context-aware assistant. ${"long project intent segment ".repeat(80)}`,
    objectivesSummary: `Keep the current turn useful and preserve long-term project intent. ${"long objective segment ".repeat(60)}`,
    constraintsSummary: `Do not leak credentials; keep the package compatible. ${"long constraint segment ".repeat(60)}`,
    principlesGuidelinesSummary: `Prefer small, testable changes. ${"long principle segment ".repeat(60)}`,
    implementationStatusSummary: `The implementation is under active development. ${"long status segment ".repeat(60)}`,
    topObjectives: ["Preserve current user intent", "Keep diagnostics safe", "Keep the long-term summary intact"], constraints: ["No credential logging", "Keep background context bounded"],
    keyFiles: [
      { path: "src/private/key-file-alpha.md", hash: "hash-alpha", whyImportant: "raw key file alpha marker", category: "other" },
      { path: "src/private/key-file-beta.md", hash: "hash-beta", whyImportant: "raw key file beta marker", category: "architecture" },
      { path: "src/private/key-file-gamma.md", hash: "hash-gamma", whyImportant: "raw key file gamma marker", category: "principles_guidelines" },
    ],
    categoryFindings: {
      vision: { found: true, rationale: "raw-category-finding vision marker", files: ["src/private/key-file-alpha.md"] },
      architecture: { found: true, rationale: "raw-category-finding architecture marker", files: ["src/private/key-file-beta.md"] },
      principles_guidelines: { found: true, rationale: "raw-category-finding principles marker", files: ["src/private/key-file-gamma.md"] },
    },
    openQuestions: ["repository audit question must stay out"], reseedNotes: "notes", lastReseedReason: "manual", lastChangedFiles: ["seed.ts"],
  };
}

test("turn extraction merges visible assistant segments, removes current turn, and filters non-visible blocks", () => {
  const messagesFromPrompt = [
    assistant([
      { type: "thinking", thinking: "private reasoning" },
      { type: "toolCall", id: "1", name: "read", arguments: { path: "src/current.ts" } },
      { type: "text", text: "first visible part" },
    ]),
    { role: "toolResult", toolCallId: "1", toolName: "read", content: [{ type: "text", text: "tool output must not enter assistant text" }], isError: false, timestamp: Date.now() },
    assistant([{ type: "text", text: "second visible part" }, { type: "thinking", thinking: "more private reasoning" }]),
  ];
  const branchMessages = [
    user("oldest"), assistant([{ type: "text", text: "oldest answer" }]),
    user("older"), assistant([{ type: "text", text: "older answer" }]),
    user("recent one"), assistant([{ type: "text", text: "recent answer" }]),
    user("recent two"), assistant([{ type: "text", text: "recent two answer" }]),
    user("current user question"), ...messagesFromPrompt,
  ];
  const turn = buildTurnContext({ turnId: "turn", sourceLeafId: "leaf", messagesFromPrompt, branchMessages, occurredAt: "now" });
  assert.equal(turn.currentUserPrompt, "current user question");
  assert.equal(turn.assistantText, "first visible part\n\nsecond visible part");
  assert.deepEqual(turn.recentTurns.map((entry) => entry.userText), ["recent two", "recent one", "older"]);
  assert.equal(turn.recentTurns.length, 3);
  assert.deepEqual(turn.unresolvedQuestions, []);
  assert.deepEqual(turn.toolSignals, ["read(src/current.ts)"]);
  assert.deepEqual(turn.touchedFiles, ["src/current.ts"]);
});

test("turn extraction truncates long visible rounds and handles placeholder/aborted turns without duplicating the current prompt", () => {
  const branchMessages = [];
  for (let index = 0; index < 4; index += 1) {
    branchMessages.push(user(`recent user ${index} ${"u".repeat(800)}`));
    branchMessages.push(assistant([{ type: "text", text: `recent answer ${index} ${"a".repeat(1800)}` }]));
  }
  branchMessages.push(user("current turn"));
  const turn = buildTurnContext({
    turnId: "long-turn", sourceLeafId: "leaf", occurredAt: "now", branchMessages,
    messagesFromPrompt: [
      user("current turn"),
      assistant([
        { type: "thinking", thinking: "private reasoning must stay out" },
        { type: "toolCall", id: "1", name: "read", arguments: { path: "src/private.ts" } },
        { type: "text", text: "visible current reply part" },
      ]),
      { role: "toolResult", toolCallId: "1", toolName: "read", content: [{ type: "text", text: "tool result must stay out" }], isError: false, timestamp: Date.now() },
      assistant([{ type: "text", text: "visible current reply end" }]),
    ],
  });
  assert.equal(turn.currentUserPrompt, "current turn");
  assert.equal(turn.assistantText, "visible current reply part\n\nvisible current reply end");
  assert.doesNotMatch(turn.assistantText, /private reasoning|tool result must stay out/);
  assert.equal(turn.recentTurns.length, 3);
  assert.equal(turn.recentTurns.some((entry) => entry.userText === "current turn"), false);

  const compact = new PromptContextBuilder(config).build(turn, null, { recentChanged: [] });
  assert.equal(compact.recentTurns.length, 3);
  assert.equal(compact.recentTurns[0].userText.length, DEFAULT_RECENT_USER_PROMPT_MAX_CHARS);
  assert.equal(compact.recentTurns[0].assistantText.length, DEFAULT_RECENT_ASSISTANT_TURN_MAX_CHARS);
  assert.ok(compact.recentTurns.reduce((total, entry) => total + entry.userText.length + entry.assistantText.length, 0) <= DEFAULT_RECENT_TURNS_MAX_CHARS);
  assert.equal(compact.recentTurns.some((entry) => entry.userText === "current turn"), false);

  const placeholder = buildTurnContext({
    turnId: "placeholder-turn", sourceLeafId: "leaf", occurredAt: "now",
    messagesFromPrompt: [user("placeholder current")],
    branchMessages: [user("previous"), assistant([{ type: "text", text: "previous answer" }]), user("placeholder current")],
  });
  assert.equal(placeholder.assistantText, "[empty]");
  assert.equal(placeholder.status, "success");
  assert.equal(placeholder.recentTurns.some((entry) => entry.userText === "placeholder current"), false);

  const aborted = buildAbortedTurnContext({
    turnId: "aborted-turn", sourceLeafId: "leaf", occurredAt: "now",
    branchMessages: [
      user("previous"), assistant([{ type: "text", text: "previous answer" }]),
      user("aborted current"),
      assistant([
        { type: "thinking", thinking: "aborted private reasoning" },
        { type: "toolCall", id: "2", name: "read", arguments: { path: "src/aborted.ts" } },
        { type: "text", text: "partial visible answer" },
      ], "aborted"),
    ],
  });
  assert.equal(aborted.status, "aborted");
  assert.equal(aborted.currentUserPrompt, "aborted current");
  assert.equal(aborted.assistantText, "partial visible answer");
  assert.doesNotMatch(aborted.assistantText, /aborted private reasoning/);
  assert.equal(aborted.recentTurns.some((entry) => entry.userText === "aborted current"), false);
  assert.match(aborted.abortContextNote, /aborted/);
});

test("question extraction supports Chinese punctuation, closers, filtering, and limits", () => {
  assert.deepEqual(
    extractUnresolvedQuestions("这一步可以继续吗？\nNeed another check?\n不是问题。\n？\n真的吗？）\n引用中文？”\n书名号？」\n引用英文?\"\n括号里的问题?)\nCould you run it?\n"),
    ["这一步可以继续吗？", "Need another check?", "真的吗？）", "引用中文？”", "书名号？」", "引用英文?\"", "括号里的问题?)", "Could you run it?"],
  );
  assert.deepEqual(extractUnresolvedQuestions("one?\ntwo？\nthree?", 2), ["one?", "two？"]);
  assert.deepEqual(extractUnresolvedQuestions("？！？\n!!!?\n**?**\nThis is a statement."), []);
});

test("context builder renders three priority layers and preserves the complete seed input", async () => {
  const seed = completeSeed();
  const before = structuredClone(seed);
  const turn = {
    turnId: "turn", sourceLeafId: "leaf", assistantText: "最新 AI 回复。下一步要继续吗？", assistantUsage: undefined,
    status: "success", occurredAt: "now", currentUserPrompt: "当前用户问题：请继续修复吗？", recentUserPrompts: ["当前用户问题：请继续修复吗？", "recent one"],
    recentTurns: [
      { userText: "recent one", assistantText: "recent answer" },
      { userText: "current user question", assistantText: "duplicate current should not be rendered" },
    ], toolSignals: ["read(src/current.ts)"], touchedFiles: ["src/current.ts"], unresolvedQuestions: ["下一步要继续吗？"],
    abortContextNote: undefined,
  };
  const context = new PromptContextBuilder(config).build(turn, seed, { recentChanged: [] });
  const prompt = renderSuggestionPrompt(context);
  assert.ok(prompt.indexOf("Priority 1: Current Turn (Highest Priority)") < prompt.indexOf("Priority 2: Recent Conversation"));
  assert.ok(prompt.indexOf("Priority 2: Recent Conversation") < prompt.indexOf("Priority 3: Project Background (Low-Priority Reference Only)"));
  assert.ok(prompt.indexOf("当前用户问题") < prompt.indexOf("recent one"));
  assert.ok(prompt.indexOf("Guidance:") > prompt.indexOf("Priority 3: Project Background"));
  assert.match(prompt, /current user question and the latest visible AI reply as the primary evidence/);
  assert.match(prompt, /must not override/);
  assert.match(prompt, /下一步要继续吗？/);
  assert.doesNotMatch(prompt, /repository audit question must stay out/);
  assert.doesNotMatch(prompt, /raw-category-finding/);
  assert.doesNotMatch(prompt, /key-file-alpha\.md|key-file-beta\.md|key-file-gamma\.md/);
  assert.doesNotMatch(prompt, /raw key file alpha marker|raw key file beta marker|raw key file gamma marker/);
  assert.deepEqual(Object.keys(context.projectBackground).sort(), [
    "constraints", "constraintsSummary", "implementationStatusSummary", "objectivesSummary",
    "principlesGuidelinesSummary", "projectIntentSummary", "topObjectives",
  ]);
  assert.ok(context.projectBackground.projectIntentSummary.length <= 420);
  assert.ok(context.projectBackground.objectivesSummary.length <= 260);
  const background = prompt.slice(prompt.indexOf("Priority 3:"), prompt.indexOf("Guidance:"));
  assert.ok(background.length <= DEFAULT_PROJECT_BACKGROUND_MAX_CHARS + 100);
  assert.deepEqual(seed, before);

  const { loaded, normalized } = await (async () => {
    const root = await mkdtemp(join(tmpdir(), "suggester-context-layering-"));
    try {
      const store = new JsonSeedStore(join(root, "seed.json"));
      await store.save(seed);
      assert.deepEqual(await store.load(), seed);
      const paths = getSuggesterStoragePaths(root, join(root, "agent"), join(root, "home"));
      await mkdir(paths.projectDir, { recursive: true });
      await writeFile(paths.projectConfigPath, JSON.stringify({ schemaVersion: 8, suggestion: { fastPathContinueOnError: false } }));
      const loadedConfig = await new FileConfigLoader(root, join(root, "agent"), join(root, "home")).load({ readOnly: true });
      const normalizedConfig = normalizeOverrideConfig({ schemaVersion: 8, suggestion: { fastPathContinueOnError: false } }, config);
      return { loaded: loadedConfig, normalized: normalizedConfig };
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  })();
  assert.equal(loaded.schemaVersion, 8);
  assert.equal(loaded.suggestion.fastPathContinueOnError, false);
  assert.equal(normalized.config.schemaVersion, 8);
  assert.equal(normalized.config.suggestion.fastPathContinueOnError, false);
});

test("long sessions preserve the initial user anchor and earlier prompts without duplicating RecentTurns", () => {
  const branchMessages = [
    user("initial root goal: keep suggester focused on ChatInput"),
    assistant([{ type: "text", text: "initial reply" }]),
    user("step two middle task"),
    assistant([{ type: "text", text: "middle two reply" }]),
    user("step three middle task"),
    assistant([{ type: "text", text: "middle three reply" }]),
    user("step four pre-recent task"),
    assistant([{ type: "text", text: "step four reply" }]),
    user("recent three"),
    assistant([{ type: "text", text: "recent three reply" }]),
    user("recent two"),
    assistant([{ type: "text", text: "recent two reply" }]),
    user("recent one"),
    assistant([{ type: "text", text: "recent one reply" }]),
    user("current turn question"),
    assistant([{ type: "text", text: "current turn reply" }]),
  ];
  const turn = buildTurnContext({
    turnId: "long-history",
    sourceLeafId: "leaf",
    occurredAt: "now",
    branchMessages,
    messagesFromPrompt: branchMessages.slice(-2),
  });
  assert.deepEqual(turn.recentTurns.map((entry) => entry.userText), ["recent one", "recent two", "recent three"]);
  assert.deepEqual(turn.earlierUserPrompts, [
    "initial root goal: keep suggester focused on ChatInput",
    "step two middle task",
    "step three middle task",
    "step four pre-recent task",
  ]);
  const context = new PromptContextBuilder(config).build(turn, null, { recentChanged: [] });
  assert.deepEqual(context.earlierUserPrompts, [
    "initial root goal: keep suggester focused on ChatInput",
    "step two middle task",
    "step three middle task",
    "step four pre-recent task",
  ]);
  const prompt = renderSuggestionPrompt(context);
  const earlierBlock = prompt.slice(prompt.indexOf("EarlierUserPrompts:"), prompt.indexOf("RecentUserCorrections:"));
  assert.match(earlierBlock, /initial root goal: keep suggester focused on ChatInput/);
  assert.match(earlierBlock, /step four pre-recent task/);
  assert.doesNotMatch(earlierBlock, /recent one|recent two|recent three|current turn question/);

  // Short session (<= 3 prior turns) leaves EarlierUserPrompts empty instead of repeating RecentTurns.
  const shortBranch = [
    user("first prior"),
    assistant([{ type: "text", text: "first reply" }]),
    user("second prior"),
    assistant([{ type: "text", text: "second reply" }]),
    user("active turn"),
    assistant([{ type: "text", text: "active reply" }]),
  ];
  const shortTurn = buildTurnContext({
    turnId: "short-history",
    sourceLeafId: "leaf",
    occurredAt: "now",
    branchMessages: shortBranch,
    messagesFromPrompt: shortBranch.slice(-2),
  });
  assert.deepEqual(shortTurn.earlierUserPrompts, []);
  const shortPrompt = renderSuggestionPrompt(new PromptContextBuilder(config).build(shortTurn, null, { recentChanged: [] }));
  const shortEarlierBlock = shortPrompt.slice(shortPrompt.indexOf("EarlierUserPrompts:"), shortPrompt.indexOf("RecentUserCorrections:"));
  assert.match(shortEarlierBlock, /\(none\)/);
  assert.doesNotMatch(shortEarlierBlock, /first prior|second prior/);
});

test("dynamic keyFiles selection prioritizes strict task matches, avoids generic false positives, and caps Priority 3", () => {
  const seed = {
    ...completeSeed(),
    keyFiles: [
      { path: "README.md", hash: "h0", whyImportant: "Project overview and quickstart readme", category: "vision" },
      { path: "package.json", hash: "h1", whyImportant: "Package dependencies and scripts", category: "architecture" },
      { path: "components/ChatInput.tsx", hash: "h2", whyImportant: "Renders composer ghost text via `setEditorSuggestion`", category: "architecture" },
      { path: "docs/reader/发布流程.md", hash: "h3", whyImportant: "Explains 30142 preview and 30141 promote release flow", category: "principles_guidelines" },
      { path: "app/api/agent/[id]/route.ts", hash: "h4", whyImportant: "Handles agent RPC commands", category: "architecture" },
      { path: "app/api/agent/[id]/events/route.ts", hash: "h5", whyImportant: "Streams SSE events for active sessions", category: "architecture" },
      { path: ".aoci/ledger.jsonl", hash: "h6", whyImportant: "Audit governance ledger history", category: "principles_guidelines" },
    ],
  };

  // Prose mentioning generic words like "readme" or "package" must NOT pull unrelated generic files.
  const genericProseTurn = {
    turnId: "t-generic", sourceLeafId: "leaf", assistantText: "Checked the package readme details and session config.",
    status: "success", occurredAt: "now", currentUserPrompt: "Can we update the package readme?", recentUserPrompts: [],
    recentTurns: [], toolSignals: [], touchedFiles: [], recentTouchedFiles: [], unresolvedQuestions: [],
  };
  const genericContext = new PromptContextBuilder(config).build(genericProseTurn, seed, { recentChanged: [] });
  assert.deepEqual(genericContext.relevantKeyFiles, []);
  const genericPrompt = renderSuggestionPrompt(genericContext);
  assert.doesNotMatch(genericPrompt, /RelevantKeyFiles/);

  // Explicit touched path, same-dir sibling, and specific technical/port token (30142) match cleanly and cap at 3.
  const matchedTurn = {
    turnId: "t-match", sourceLeafId: "leaf", assistantText: "Updated ChatInput ghost rendering and checked 30142 preview.",
    status: "success", occurredAt: "now", currentUserPrompt: "继续核对 ChatInput.tsx 和 30142 预览",
    recentUserPrompts: [], recentTurns: [], toolSignals: ["read(app/api/agent/[id]/route.ts)"],
    touchedFiles: ["app/api/agent/[id]/route.ts"], recentTouchedFiles: ["components/ChatInput.tsx"],
    unresolvedQuestions: [],
  };
  const matchedContext = new PromptContextBuilder(config).build(matchedTurn, seed, { recentChanged: [] });
  assert.ok(matchedContext.relevantKeyFiles.length >= 2 && matchedContext.relevantKeyFiles.length <= 3);
  assert.deepEqual(
    matchedContext.relevantKeyFiles.map((file) => file.path),
    ["app/api/agent/[id]/route.ts", "components/ChatInput.tsx", "docs/reader/发布流程.md"],
  );
  assert.equal(matchedContext.relevantKeyFiles.some((file) => file.path === ".aoci/ledger.jsonl" || file.path === "README.md"), false);
  const matchedPrompt = renderSuggestionPrompt(matchedContext);
  const background = matchedPrompt.slice(matchedPrompt.indexOf("Priority 3:"), matchedPrompt.indexOf("Guidance:"));
  assert.match(background, /RelevantKeyFiles \(matched to current turn\):/);
  assert.match(background, /components\/ChatInput\.tsx/);
  assert.match(background, /docs\/reader\/发布流程\.md/);
  assert.ok(background.length <= DEFAULT_PROJECT_BACKGROUND_MAX_CHARS + 100);
});
