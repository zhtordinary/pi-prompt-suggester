import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { ExtensionAccountingLedger, EXTENSION_USAGE_ENTRY } = await jiti.import("./accounting-ledger.ts");
const { PiModelClient } = await jiti.import("../model/pi-model-client.ts");
const stats = (calls = 0, inputTokens = 0) => ({ calls, inputTokens, outputTokens: calls * 3, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: inputTokens + calls * 3, costTotal: 999 });
const digest = (id) => createHash("sha256").update(id).digest("hex");
const usage = { input: 100, output: 10, cacheRead: 20, cacheWrite: 5, cacheWrite1h: 2, reasoning: 3, totalTokens: 135, cost: { total: 999 } };

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "suggester-accounting-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let current;
  const entries = [];
  const state = { suggestionUsage: stats(2, 200), seederUsage: stats(1, 300) };
  const context = (sessionId, sessionFile = join(root, `${sessionId}.jsonl`)) => ({ sessionManager: { getSessionId: () => sessionId, getSessionFile: () => sessionFile } });
  const first = context("session-a"); current = first;
  const stateReader = { load: async () => state };
  const ledger = new ExtensionAccountingLedger({ appendEntry: (type, value) => entries.push({ type, value }) }, { getContext: () => current }, stateReader, root);
  return { root, ledger, entries, state, stateReader, first, context, setContext: (ctx) => { current = ctx; }, dir: (id) => join(root, "session-extension-usage", digest(id)) };
}

async function lines(file) { return (await readFile(file, "utf8")).trim().split("\n").map(JSON.parse); }

test("records each invocation with one stable event and snapshots prior usage without trusting SDK prices", async (t) => {
  const f = await fixture(t);
  const call = await f.ledger.begin(f.first, "suggester", "provider", "model");
  await f.ledger.finish(call, { provider: "actual", model: "actual-model", serviceTier: "PRIORITY", usage });
  const boundary = JSON.parse(await readFile(join(f.dir("session-a"), "pi-prompt-suggester.legacy.json"), "utf8"));
  assert.deepEqual(boundary.legacy, { calls: 3, input: 500, output: 9, cacheRead: 0, cacheWrite: 0, totalTokens: 509 });
  const events = await lines(join(f.dir("session-a"), "pi-prompt-suggester.jsonl"));
  assert.equal(events.length, 2);
  assert.equal(events[0].status, "started"); assert.equal(events[0].usage.usageAvailable, false);
  assert.equal(events[1].status, "settled"); assert.equal(events[1].usageEvent.id, events[0].usageEvent.id);
  assert.equal(events[1].model, "actual-model"); assert.equal(events[1].provider, "actual");
  assert.equal(events[1].serviceTier, "priority"); assert.equal(events[1].serviceTierSource, "response");
  assert.deepEqual(events[1].usage, { input: 100, output: 10, cacheRead: 20, cacheWrite: 5, cacheWrite1h: 2, reasoning: 3, totalTokens: 135, usageAvailable: true });
  assert.equal(f.entries.length, 1); assert.equal(f.entries[0].type, EXTENSION_USAGE_ENTRY);
  assert.deepEqual(f.entries[0].value, { event: events[1] });
  assert.equal(f.entries[0].value.usage, undefined, "older hosts must not treat this envelope as their own usage");
  f.state.suggestionUsage = stats(9, 900);
  await f.ledger.begin(f.first, "seeder", "p", "m");
  assert.deepEqual(JSON.parse(await readFile(join(f.dir("session-a"), "pi-prompt-suggester.legacy.json"), "utf8")), boundary);
});

test("archive waits for paid work and never retries an unknown result", async (t) => {
  const f = await fixture(t);
  const call = await f.ledger.begin(f.first, "suggester", "p", "m");
  f.ledger.setArchiveHeld(true);
  assert.deepEqual(f.ledger.archiveWork(), { status: "busy", kind: "suggester", workId: call.event.usageEvent.id });
  await f.ledger.finish(call, { unknown: true, reason: "request_failed" });
  assert.deepEqual(f.ledger.archiveWork(), { status: "blocked", reason: "background_request_result_unknown" });
  await assert.rejects(f.ledger.begin(f.first, "suggester", "p", "m"), { name: "AbortError" });
  assert.equal((await lines(join(f.dir("session-a"), "pi-prompt-suggester.jsonl"))).length, 2);
  await f.ledger.finish(call, { usage });
  assert.deepEqual(f.ledger.archiveWork(), { status: "ready" });
});

test("a late response remains attributed to its original session and never appends to the new one", async (t) => {
  const f = await fixture(t);
  const call = await f.ledger.begin(f.first, "seeder", "p", "m");
  const second = f.context("session-b"); f.setContext(second);
  await f.ledger.finish(call, { usage });
  assert.equal(f.entries.length, 0);
  const events = await lines(join(f.dir("session-a"), "pi-prompt-suggester.jsonl"));
  assert.equal(events[1].status, "settled"); assert.equal(events[1].usage.usageAvailable, true);
  const next = await f.ledger.begin(second, "suggester", "p2", "m2");
  await f.ledger.finish(next, { usage });
  assert.equal(f.entries.length, 1); assert.equal(f.entries[0].value.event.provider, "p2");
  assert.notEqual(f.entries[0].value.event.usageEvent.id, events[1].usageEvent.id);
});

test("missing usage stays unknown and unsupported providers are marked not sent", async (t) => {
  const f = await fixture(t);
  const missing = await f.ledger.begin(f.first, "suggester", "p", "m");
  await f.ledger.finish(missing, { usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 } });
  assert.deepEqual(f.entries[0].value.event.usage, { usageAvailable: false });
  const unsupported = await f.ledger.begin(f.first, "suggester", "p", "m");
  await f.ledger.finish(unsupported, { notSent: true });
  const events = await lines(join(f.dir("session-a"), "pi-prompt-suggester.jsonl"));
  assert.equal(events.at(-1).status, "not_sent"); assert.equal(f.entries.length, 1);
});

test("records aggregate coverage using the exact events of the original session", async (t) => {
  const f = await fixture(t);
  const call = await f.ledger.begin(f.first, "suggester", "p", "m");
  await f.ledger.finish(call, { usage });
  const sessionFile = f.first.sessionManager.getSessionFile();
  const totals = { inputTokens: 100, outputTokens: 10, cacheReadTokens: 20, cacheWriteTokens: 5, totalTokens: 135, costTotal: 0,
    accounting: { sessionId: "session-a", sessionFile, eventIds: [call.event.usageEvent.id] } };
  await f.ledger.recordCoverage({ persistent: true, sessionId: "session-b", sessionFile }, "suggester", totals);
  await f.ledger.recordCoverage({ persistent: true, sessionId: "session-a", sessionFile }, "suggester", totals);
  const events = await lines(join(f.dir("session-a"), "pi-prompt-suggester.jsonl"));
  assert.equal(events.length, 3); assert.equal(events[2].type, "aggregate_coverage");
  assert.deepEqual(events[2].eventIds, [events[1].usageEvent.id]);
  assert.deepEqual(events[2].usage, { input: 100, output: 10, cacheRead: 20, cacheWrite: 5, totalTokens: 135 });
});

test("concurrent starts preserve one legacy boundary and unique event identities", async (t) => {
  const f = await fixture(t);
  const calls = await Promise.all([f.ledger.begin(f.first, "seeder", "p", "m"), f.ledger.begin(f.first, "seeder", "p", "m")]);
  await Promise.all(calls.map((call) => f.ledger.finish(call, { usage })));
  const events = await lines(join(f.dir("session-a"), "pi-prompt-suggester.jsonl"));
  assert.equal(new Set(events.map((event) => event.usageEvent.id)).size, 2);
  assert.equal(events.filter((event) => event.status === "settled").length, 2);
  assert.deepEqual((await readdir(f.dir("session-a"))).sort(), ["pi-prompt-suggester.jsonl", "pi-prompt-suggester.legacy.json"]);
});

test("refuses a symlinked accounting directory before the model is called", async (t) => {
  const f = await fixture(t);
  const other = join(f.root, "other"); await mkdir(other);
  await symlink(other, join(f.root, "session-extension-usage"));
  await assert.rejects(f.ledger.begin(f.first, "suggester", "p", "m"), /physical/);
  assert.deepEqual(await readdir(other), []);
});

test("an explicitly ephemeral session uses an in-memory entry without creating a ledger", async (t) => {
  const f = await fixture(t);
  const ephemeral = f.context("ephemeral", undefined);
  ephemeral.sessionManager.getSessionFile = () => undefined; f.setContext(ephemeral);
  const call = await f.ledger.begin(ephemeral, "suggester", "p", "m");
  await f.ledger.finish(call, { usage });
  assert.equal(f.entries.length, 1);
  assert.deepEqual(await readdir(f.root), []);
});

test("shutdown records unknown, aborts in-flight work and drops a late priced result without recreating deleted files", async (t) => {
  const f = await fixture(t);
  const call = await f.ledger.begin(f.first, "suggester", "p", "m");
  await f.ledger.shutdown();
  assert.equal(call.signal.aborted, true);
  await assert.rejects(f.ledger.begin(f.first, "suggester", "p", "m"), /shut/i);
  const file = join(f.dir("session-a"), "pi-prompt-suggester.jsonl");
  const events = await lines(file);
  assert.deepEqual(events.map((event) => event.status), ["started", "unknown"]);
  assert.equal(events[1].reason, "shutdown");
  assert.equal(events[1].usage.usageAvailable, false);
  await rm(f.dir("session-a"), { recursive: true, force: true });
  f.setContext(undefined);
  await f.ledger.finish(call, { usage });
  await f.ledger.recordCoverage({ persistent: true, sessionId: "session-a", sessionFile: f.first.sessionManager.getSessionFile() }, "suggester", {
    inputTokens: 100, outputTokens: 10, cacheReadTokens: 20, cacheWriteTokens: 5, totalTokens: 135, costTotal: 0,
    accounting: { sessionId: "session-a", sessionFile: f.first.sessionManager.getSessionFile(), eventIds: [call.event.usageEvent.id] },
  });
  await assert.rejects(readdir(f.dir("session-a")), { code: "ENOENT" });
});

test("shutdown racing accounting initialization prevents dispatch and leaves no started-only event", async (t) => {
  const f = await fixture(t);
  let entered, release;
  const loading = new Promise((resolve) => { entered = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  f.stateReader.load = async () => { entered(); await gate; return f.state; };
  const starting = f.ledger.begin(f.first, "suggester", "p", "m").then(() => null, (error) => error);
  await loading;
  const shutdown = f.ledger.shutdown();
  release();
  await shutdown;
  assert.ok(await starting instanceof Error);
  const files = await readdir(f.dir("session-a"));
  if (files.includes("pi-prompt-suggester.jsonl")) {
    const events = await lines(join(f.dir("session-a"), "pi-prompt-suggester.jsonl"));
    assert.notEqual(events.at(-1).status, "started");
    assert.equal(events.at(-1).status, "not_sent");
  }
});

test("an already stopped agent never starts or records a new model call", async (t) => {
  const f = await fixture(t);
  const key = Symbol.for("claude-bridge:activeStreamSimple"), previous = globalThis[key];
  t.after(() => { if (previous === undefined) delete globalThis[key]; else globalThis[key] = previous; });
  const model = { api: "claude-bridge", provider: "fixture", id: "fixture" }, abort = new AbortController();
  abort.abort();
  f.first.model = model; f.first.signal = abort.signal;
  f.first.modelRegistry = { getAll: () => [model], getApiKeyAndHeaders: async () => ({ ok: true }) };
  let dispatched = 0;
  globalThis[key] = () => { dispatched += 1; throw new Error("must not dispatch"); };
  const client = new PiModelClient({ getContext: () => f.first }, undefined, f.root, f.ledger);
  await assert.rejects(client.completePrompt("fixture"), /aborted before dispatch/);
  assert.equal(dispatched, 0);
  assert.deepEqual(await readdir(f.root), []);
});

test("an agent abort cancels the provider and records unknown rather than not sent", async (t) => {
  const f = await fixture(t);
  const key = Symbol.for("claude-bridge:activeStreamSimple"), previous = globalThis[key];
  t.after(() => { if (previous === undefined) delete globalThis[key]; else globalThis[key] = previous; });
  const model = { api: "claude-bridge", provider: "fixture", id: "fixture" }, abort = new AbortController();
  f.first.model = model; f.first.signal = abort.signal;
  f.first.modelRegistry = { getAll: () => [model], getApiKeyAndHeaders: async () => ({ ok: true }) };
  let started, respond;
  const requested = new Promise((resolve) => { started = resolve; });
  const result = new Promise((resolve, reject) => {
    respond = () => resolve({ content: [{ type: "text", text: "late" }], usage });
    globalThis[key] = (_model, _context, options) => {
      options.signal.addEventListener("abort", () => reject(new Error("provider aborted")), { once: true });
      started();
      return { result: () => result };
    };
  });
  const client = new PiModelClient({ getContext: () => f.first }, undefined, f.root, f.ledger);
  const pending = client.completePrompt("fixture").then(() => undefined, (error) => error);
  const watchdog = new AbortController();
  try {
    await requested;
    abort.abort();
    const outcome = await Promise.race([pending, delay(1000, undefined, { signal: watchdog.signal }).then(() => { throw new Error("provider was not aborted"); })]);
    assert.match(outcome.message, /abort/i);
    const events = await lines(join(f.dir("session-a"), "pi-prompt-suggester.jsonl"));
    assert.deepEqual(events.map((event) => event.status), ["started", "unknown"]);
    assert.equal(events[1].reason, "aborted");
  } finally {
    watchdog.abort();
    respond();
    await pending;
  }
});

test("an agent abort releases a non-cooperative provider and records its late usage", async (t) => {
  const f = await fixture(t);
  const key = Symbol.for("claude-bridge:activeStreamSimple"), previous = globalThis[key];
  t.after(() => { if (previous === undefined) delete globalThis[key]; else globalThis[key] = previous; });
  const model = { api: "claude-bridge", provider: "fixture", id: "fixture" }, abort = new AbortController();
  f.first.model = model; f.first.signal = abort.signal;
  f.first.modelRegistry = { getAll: () => [model], getApiKeyAndHeaders: async () => ({ ok: true }) };
  let started, respond;
  const requested = new Promise((resolve) => { started = resolve; });
  const result = new Promise((resolve) => { respond = () => resolve({ content: [{ type: "text", text: "late" }], usage }); });
  globalThis[key] = () => { started(); return { result: () => result }; };
  const client = new PiModelClient({ getContext: () => f.first }, undefined, f.root, f.ledger);
  const pending = client.completePrompt("fixture").then(() => undefined, (error) => error);
  const watchdog = new AbortController();
  const file = join(f.dir("session-a"), "pi-prompt-suggester.jsonl");
  try {
    await requested;
    abort.abort();
    const outcome = await Promise.race([pending, delay(1000, undefined, { signal: watchdog.signal }).then(() => { throw new Error("abort waited for the provider"); })]);
    assert.ok(outcome instanceof Error);
    let events = await lines(file);
    assert.deepEqual(events.map((event) => event.status), ["started", "unknown"]);
    assert.equal(events[1].reason, "aborted");
    respond();
    for (let i = 0; i < 100; i += 1) {
      events = await lines(file);
      if (events.at(-1).status === "settled") break;
      await delay(10);
    }
    assert.deepEqual(events.map((event) => event.status), ["started", "unknown", "settled"]);
    assert.equal(events.at(-1).usage.usageAvailable, true);
    assert.equal(new Set(events.map((event) => event.usageEvent.id)).size, 1);
  } finally {
    watchdog.abort();
    respond();
    await pending;
  }
});

test("a model result arriving after shutdown is dropped and never recreates deleted accounting data", async (t) => {
  const f = await fixture(t);
  const key = Symbol.for("claude-bridge:activeStreamSimple"), previous = globalThis[key];
  t.after(() => { if (previous === undefined) delete globalThis[key]; else globalThis[key] = previous; });
  const model = { api: "claude-bridge", provider: "fixture", id: "fixture" };
  f.first.model = model;
  f.first.modelRegistry = { getAll: () => [model], getApiKeyAndHeaders: async () => ({ ok: true }) };
  let started, respond, signal;
  const requested = new Promise((resolve) => { started = resolve; });
  const response = new Promise((resolve) => { respond = resolve; });
  globalThis[key] = (_model, _context, options) => {
    signal = options.signal;
    started();
    return { result: () => response };
  };
  const runtime = { getContext: () => f.first };
  const client = new PiModelClient(runtime, undefined, f.root, f.ledger);
  const pending = client.completePrompt("fixture", undefined, undefined, undefined, undefined, { allowEmptyText: true }).then(() => undefined, (error) => error);
  await requested;
  await f.ledger.shutdown();
  assert.equal(signal.aborted, true);
  assert.match((await pending).message, /abort/i);
  const file = join(f.dir("session-a"), "pi-prompt-suggester.jsonl");
  const events = await lines(file);
  assert.deepEqual(events.map((event) => event.status), ["started", "unknown"]);
  assert.equal(events[1].reason, "shutdown");
  await rm(f.dir("session-a"), { recursive: true, force: true });
  f.setContext(undefined);
  respond({ content: [{ type: "text", text: "suggestion" }], usage });
  await delay(50);
  await assert.rejects(readdir(f.dir("session-a")), { code: "ENOENT" });
  assert.equal(f.entries.length, 0);
});
