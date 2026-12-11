import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fauxProvider } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const { PiExtensionAdapter } = await createJiti(import.meta.url).import("./extension-adapter.ts");

test("a real headless Pi session does not start a suggestion; an interactive session still does", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "suggester-headless-session-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const faux = fauxProvider({ models: [{ id: "suggester-fixture" }] });
  const modelRuntime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory();
  const turns = [];
  const wiring = {
    onSessionStart: async () => {},
    onAgentEnd: async (turn, ctx) => { turns.push({ status: turn.status, hasUI: ctx.hasUI }); },
  };
  const resourceLoader = new DefaultResourceLoader({
    cwd: root, agentDir: root, settingsManager, noExtensions: true,
    noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    extensionFactories: [{ name: "suggester-fixture", factory: (pi) => new PiExtensionAdapter(pi, wiring).register() }],
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd: root, agentDir: root, modelRuntime, model: faux.getModel("suggester-fixture"),
    sessionManager: SessionManager.inMemory(root), settingsManager, resourceLoader,
  });
  t.after(() => session.dispose());

  await session.bindExtensions({ mode: "print" });
  assert.equal(session.extensionRunner.hasUI(), false);
  await session.extensionRunner.emit({ type: "agent_end", messages: [] });
  assert.deepEqual(turns, []);

  await session.bindExtensions({ mode: "interactive", uiContext: {} });
  assert.equal(session.extensionRunner.hasUI(), true);
  await session.extensionRunner.emit({ type: "agent_end", messages: [] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(turns, [{ status: "aborted", hasUI: true }]);
});

test("agent_end does not await auxiliary suggestion work", async () => {
  const handlers = {};
  let release;
  let startedResolve;
  let finished = false;
  const started = new Promise((resolve) => { startedResolve = resolve; });
  const wiring = {
    onSessionStart: async () => {},
    onAgentEnd: async () => {
      startedResolve();
      await new Promise((resolve) => { release = resolve; });
      finished = true;
    },
  };
  const pi = {
    on: (name, handler) => { handlers[name] = handler; },
    registerCommand: () => {},
  };
  new PiExtensionAdapter(pi, wiring).register();

  const eventPromise = handlers.agent_end(
    { messages: [] },
    { hasUI: true, sessionManager: { getBranch: () => [], getLeafId: () => "leaf-1" } },
  );
  await started;
  const returned = await Promise.race([
    Promise.resolve(eventPromise).then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), 50)),
  ]);
  assert.equal(returned, true, "agent_end must return before the auxiliary request settles");
  assert.equal(finished, false);

  release();
  for (let attempt = 0; attempt < 20 && !finished; attempt += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(finished, true);
});
