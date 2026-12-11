import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { normalizeOverrideConfig } = await jiti.import("../../config/schema.ts");
const { PiModelClient } = await jiti.import("./pi-model-client.ts");
const { getThinkingOptions } = await jiti.import("../pi/commands/shared.ts");
const defaults = JSON.parse(await readFile(new URL("../../../config/prompt-suggester.config.json", import.meta.url), "utf8"));
const noLog = { info() {}, debug() {}, warn() {}, error() {} };

test("user and project configuration retain every input-box thinking level", () => {
  for (const level of ["auto", "off", "minimal", "low", "medium", "high", "xhigh", "max", "session-default"]) {
    const normalized = normalizeOverrideConfig({ schemaVersion: defaults.schemaVersion, inference: { suggesterThinking: level, seederThinking: level } }, defaults);
    assert.equal(normalized.config.inference?.suggesterThinking, level);
    assert.equal(normalized.config.inference?.seederThinking, level);
  }
});

test("selected, automatic, off and session-following levels reach provider calls", async (t) => {
  const key = Symbol.for("claude-bridge:activeStreamSimple"), previous = globalThis[key], captured = [];
  t.after(() => { if (previous === undefined) delete globalThis[key]; else globalThis[key] = previous; });
  globalThis[key] = (_model, _context, options) => {
    captured.push(options.reasoning);
    return { result: async () => ({ content: [{ type: "text", text: "fixture" }], usage: {} }) };
  };
  const model = { api: "claude-bridge", provider: "fixture", id: "m", reasoning: true, thinkingLevelMap: { xhigh: "xhigh", max: "max" } };
  const ctx = { model, thinkingLevel: "medium", scopedModels: [], modelRegistry: { getAll: () => [model], getApiKeyAndHeaders: async () => ({ ok: true }) } };
  const host = { events: { emit(_name, request) { request.level = "high"; } }, getThinkingLevel: () => "low" };
  const client = new PiModelClient({ getContext: () => ctx }, noLog, process.cwd(), undefined, host);
  for (const level of ["max", "off", "session-default", "auto"]) {
    await client.completePrompt("fixture", undefined, { thinkingLevel: level });
  }
  ctx.thinkingLevel = undefined;
  await client.completePrompt("fixture", undefined, { thinkingLevel: "session-default" });
  assert.deepEqual(captured, ["max", undefined, "medium", "high", "low"]);
});

test("reasoning selection preserves per-call usage accounting", async (t) => {
  const key = Symbol.for("claude-bridge:activeStreamSimple"), previous = globalThis[key], finished = [];
  t.after(() => { if (previous === undefined) delete globalThis[key]; else globalThis[key] = previous; });
  globalThis[key] = (_model, _context, options) => {
    assert.equal(options.reasoning, "max");
    return { result: async () => ({ content: [{ type: "text", text: "fixture" }], usage: { input: 3, output: 4 }, provider: "fixture", model: "m" }) };
  };
  const model = { api: "claude-bridge", provider: "fixture", id: "m", reasoning: true, thinkingLevelMap: { max: "max" } };
  const ctx = { model, modelRegistry: { getAll: () => [model], getApiKeyAndHeaders: async () => ({ ok: true }) } };
  const call = { sessionId: "fixture-session", sessionFile: "fixture.jsonl", event: { usageEvent: { id: "usage-fixture" } } };
  const accounting = { async begin() { return call; }, async finish(...args) { finished.push(args); } };
  const client = new PiModelClient({ getContext: () => ctx }, noLog, process.cwd(), accounting);
  const result = await client.completePrompt("fixture", undefined, { thinkingLevel: "max" });
  assert.deepEqual(result.usage.accounting.eventIds, ["usage-fixture"]);
  assert.equal(finished.length, 1);
  assert.equal(finished[0][1].usage.input, 3);
});

test("unsupported explicit levels are rejected before authentication or inference", async () => {
  let authCalls = 0;
  const ctx = { model: undefined, thinkingLevel: "medium", modelRegistry: { getAll: () => [ctx.model], getApiKeyAndHeaders: async () => { authCalls++; return { ok: true }; } } };
  const client = new PiModelClient({ getContext: () => ctx }, noLog);
  for (const model of [
    { api: "claude-bridge", provider: "fixture", id: "m", reasoning: false },
    { api: "claude-bridge", provider: "fixture", id: "m", reasoning: true, thinkingLevelMap: { xhigh: null } },
  ]) {
    ctx.model = model;
    assert.ok(!getThinkingOptions(ctx, "session-default").includes("xhigh"));
    await assert.rejects(client.completePrompt("fixture", undefined, { thinkingLevel: "xhigh" }), /does not support thinking level xhigh/i);
  }
  assert.equal(authCalls, 0);
});
