import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import { registerApiProvider, unregisterApiProviders } from "@earendil-works/pi-ai/compat";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const extension = (await jiti.import("../../index.ts")).default;
const { acquireSessionLifecycleLease } = await jiti.import("./session-lifecycle-lease.ts");

async function bounded(promise, message) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), 5000); })]);
  } finally { clearTimeout(timer); }
}

test("a real session closes in-flight accounting and keeps a late response out of the closed session", async () => {
  const root = await mkdtemp(join(tmpdir(), "suggester-session-shutdown-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  let session, pending, respond;
  const source = "suggester-session-shutdown";
  const response = { content: [{ type: "text", text: "next" }], usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 12 } };
  try {
    const faux = fauxProvider({ models: [{ id: "interactive-fixture" }] });
    faux.setResponses([fauxAssistantMessage([fauxText("answer")])]);
    let requested, signal;
    const started = new Promise((resolve) => { requested = resolve; });
    const result = new Promise((resolve) => { respond = resolve; });
    registerApiProvider({ api: faux.api, stream: () => { throw new Error("unexpected stream"); }, streamSimple: (_model, _context, options) => {
      signal = options.signal;
      requested();
      return { result: () => result };
    } }, source);
    const modelRuntime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null, refreshOnCreate: false });
    modelRuntime.registerNativeProvider(faux.provider);
    const settingsManager = SettingsManager.inMemory();
    const resourceLoader = new DefaultResourceLoader({
      cwd: root, agentDir: root, settingsManager, noExtensions: true,
      noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      extensionFactories: [{ name: "suggester-fixture", factory: extension }],
    });
    await resourceLoader.reload();
    const sessions = join(root, "sessions"); await mkdir(sessions);
    ({ session } = await createAgentSession({
      cwd: root, agentDir: root, modelRuntime, model: faux.getModel("interactive-fixture"),
      sessionManager: SessionManager.create(root, sessions), settingsManager, resourceLoader,
    }));
    const uiContext = { setStatus() {}, setWidget() {}, setExtensionUsage() {}, setEditorSuggestion() {}, setEditorComponent() {},
      getEditorText: () => "", setEditorText() {}, notify() {}, theme: { fg: (_style, value) => value } };
    const errors = [];
    await session.bindExtensions({ mode: "rpc", uiContext, onError: (error) => errors.push(String(error.error)) });
    pending = session.prompt("fixture prompt");
    await bounded(started, "suggestion request did not start");
    assert.throws(() => acquireSessionLifecycleLease(root, session.sessionId, "exclusive"), { code: "ELOCKED" });
    await bounded(session.extensionRunner.emit({ type: "session_tree", newLeafId: null }), "session_tree did not finish");
    await bounded(session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }), "shutdown did not finish");
    const releaseExclusive = acquireSessionLifecycleLease(root, session.sessionId, "exclusive");
    releaseExclusive();
    const journalDir = join(root, "session-extension-usage", createHash("sha256").update(session.sessionId).digest("hex"));
    const journal = join(journalDir, "pi-prompt-suggester.jsonl");
    const events = (await readFile(journal, "utf8")).trim().split("\n").map(JSON.parse);
    assert.deepEqual(events.map((event) => event.status), ["started", "unknown"]);
    assert.equal(events[1].reason, "shutdown");
    assert.equal(signal.aborted, true);

    await rm(journalDir, { recursive: true, force: true });
    respond(response);
    await bounded(pending, "session did not finish after the late response");
    await delay(50);
    await assert.rejects(readdir(journalDir), { code: "ENOENT" });
    const sessionRows = (await readFile(session.sessionFile, "utf8")).trim().split("\n").map(JSON.parse);
    assert.equal(sessionRows.filter((entry) => entry.type === "custom" && entry.customType === "pi-extension-usage").length, 0);
    assert.deepEqual(errors, []);
  } finally {
    respond?.(response);
    if (pending) await bounded(pending.catch(() => {}), "pending fixture did not settle").catch(() => {});
    session?.dispose();
    unregisterApiProviders(source);
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(root, { recursive: true, force: true });
  }
});

test("session_start fails closed when an exclusive lifecycle lease is already held", async () => {
  const root = await mkdtemp(join(tmpdir(), "suggester-session-locked-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  let session;
  let releaseExclusive;
  try {
    const faux = fauxProvider({ models: [{ id: "locked-fixture" }] });
    const modelRuntime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null, refreshOnCreate: false });
    modelRuntime.registerNativeProvider(faux.provider);
    const settingsManager = SettingsManager.inMemory();
    const resourceLoader = new DefaultResourceLoader({
      cwd: root, agentDir: root, settingsManager, noExtensions: true,
      noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      extensionFactories: [{ name: "suggester-fixture", factory: extension }],
    });
    await resourceLoader.reload();
    const sessions = join(root, "sessions"); await mkdir(sessions);
    ({ session } = await createAgentSession({
      cwd: root, agentDir: root, modelRuntime, model: faux.getModel("locked-fixture"),
      sessionManager: SessionManager.create(root, sessions), settingsManager, resourceLoader,
    }));
    releaseExclusive = acquireSessionLifecycleLease(root, session.sessionId, "exclusive");
    const uiContext = { setStatus() {}, setWidget() {}, setExtensionUsage() {}, setEditorSuggestion() {}, setEditorComponent() {},
      getEditorText: () => "", setEditorText() {}, notify() {}, theme: { fg: (_style, value) => value } };
    const errors = [];
    await session.bindExtensions({ mode: "rpc", uiContext, onError: (error) => errors.push(String(error.error)) });
    assert.ok(errors.some((message) => /lock/i.test(message)), `expected lock error, got ${JSON.stringify(errors)}`);
    await assert.rejects(readdir(join(root, "session-extension-usage")), { code: "ENOENT" });
    await assert.rejects(readdir(join(root, "prompt-suggester")), { code: "ENOENT" });
  } finally {
    releaseExclusive?.();
    session?.dispose();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(root, { recursive: true, force: true });
  }
});

test("stopping a real session does not wait for detached suggestion work", async () => {
  const root = await mkdtemp(join(tmpdir(), "suggester-session-abort-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  let session, pending, respond;
  const source = "suggester-session-abort";
  try {
    const faux = fauxProvider({ models: [{ id: "abort-fixture" }] });
    faux.setResponses([fauxAssistantMessage([fauxText("answer")])]);
    let requested, signal;
    const started = new Promise((resolve) => { requested = resolve; });
    const result = new Promise((resolve) => {
      respond = () => resolve({ content: [{ type: "text", text: "late" }], usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 12 } });
      registerApiProvider({ api: faux.api, stream: () => { throw new Error("unexpected stream"); }, streamSimple: (_model, _context, options) => {
        signal = options.signal;
        requested();
        return { result: () => result };
      } }, source);
    });
    const modelRuntime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null, refreshOnCreate: false });
    modelRuntime.registerNativeProvider(faux.provider);
    const settingsManager = SettingsManager.inMemory();
    const resourceLoader = new DefaultResourceLoader({
      cwd: root, agentDir: root, settingsManager, noExtensions: true,
      noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      extensionFactories: [{ name: "suggester-fixture", factory: extension }],
    });
    await resourceLoader.reload();
    const sessions = join(root, "sessions"); await mkdir(sessions);
    ({ session } = await createAgentSession({
      cwd: root, agentDir: root, modelRuntime, model: faux.getModel("abort-fixture"),
      sessionManager: SessionManager.create(root, sessions), settingsManager, resourceLoader,
    }));
    const uiContext = { setStatus() {}, setWidget() {}, setExtensionUsage() {}, setEditorSuggestion() {}, setEditorComponent() {},
      getEditorText: () => "", setEditorText() {}, notify() {}, theme: { fg: (_style, value) => value } };
    const errors = [];
    await session.bindExtensions({ mode: "rpc", uiContext, onError: (error) => errors.push(String(error.error)) });
    pending = session.prompt("fixture prompt");
    await bounded(started, "suggestion request did not start");
    await bounded(session.abort(), "session abort did not finish");
    await pending.catch(() => {});
    const journal = join(root, "session-extension-usage", createHash("sha256").update(session.sessionId).digest("hex"), "pi-prompt-suggester.jsonl");
    let events = (await readFile(journal, "utf8")).trim().split("\n").map(JSON.parse);
    assert.equal(events[0].status, "started");
    respond();
    for (let i = 0; i < 100; i += 1) {
      events = (await readFile(journal, "utf8")).trim().split("\n").map(JSON.parse);
      if (events.some((event) => event.status === "settled")) break;
      await delay(10);
    }
    const settled = events.findLast((event) => event.status === "settled");
    assert.ok(settled);
    assert.equal(settled.usage.usageAvailable, true);
    const sessionRows = (await readFile(session.sessionFile, "utf8")).trim().split("\n").map(JSON.parse);
    const copied = sessionRows.filter((entry) => entry.type === "custom" && entry.customType === "pi-extension-usage");
    assert.equal(copied.length, 1);
    assert.equal(copied[0].data.event.usageEvent.id, settled.usageEvent.id);
    assert.deepEqual(errors, []);
  } finally {
    respond?.();
    if (pending) await bounded(pending.catch(() => {}), "pending fixture did not settle").catch(() => {});
    session?.dispose();
    unregisterApiProviders(source);
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(root, { recursive: true, force: true });
  }
});
