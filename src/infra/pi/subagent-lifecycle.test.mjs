import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import { registerApiProvider, unregisterApiProviders } from "@earendil-works/pi-ai/compat";
import * as pi from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const require = createRequire(import.meta.url);
const subagentsEntry = require.resolve("pi-subagents");
const subagentsRoot = subagentsEntry.endsWith(`${join("bundle", "index.js")}`)
  ? dirname(dirname(subagentsEntry))
  : dirname(subagentsEntry);
const { createDefaultChildSessionFactory } = await import(pathToFileURL(join(subagentsRoot, "src/runs/shared/child-session.js")));
const { runChildSession } = await import(pathToFileURL(join(subagentsRoot, "src/runs/background/run-child-session.js")));
const extension = (await createJiti(import.meta.url).import("../../index.ts")).default;

test("a real background child completes without an extra suggester request or accounting journal", async () => {
  const root = await mkdtemp(join(tmpdir(), "suggester-child-lifecycle-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  let factory;
  const source = "suggester-child-lifecycle";
  try {
    const faux = fauxProvider({ models: [{ id: "child-fixture" }] });
    faux.setResponses([fauxAssistantMessage([fauxText("child finished")]), fauxAssistantMessage([fauxText("suggestion")])]);
    registerApiProvider({ api: faux.api, stream: faux.provider.stream, streamSimple: faux.provider.streamSimple }, source);
    const modelRuntime = await pi.ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null, refreshOnCreate: false });
    modelRuntime.registerNativeProvider(faux.provider);
    const hostPi = { ...pi, ModelRuntime: { create: async () => modelRuntime }, resolveCliModel: () => ({ model: faux.getModel("child-fixture") }) };
    factory = createDefaultChildSessionFactory({ loadPiCodingAgent: async () => hostPi });
    const session = {
      cwd: root, storage: { kind: "file", sessionFile: join(root, "child.jsonl") }, model: "fixture/child-fixture",
      extensionPaths: [], requiredExtensions: [], ambientExtensions: false,
      hooks: [{ name: "suggester-fixture", factory: extension }], runtime: { agent: "fixture", childIndex: 0 },
      noSkills: true, noContextFiles: true,
    };
    const result = await runChildSession({
      factory, prompt: "complete the fixture", writeOutputLine() {}, mutationTools: [],
      launch: { session, config: session.runtime, toolPlan: {}, capture: { finalDrainHeld: () => false } },
    });
    assert.equal(result.exitCode, 0, result.error);
    assert.equal(faux.state.callCount, 1, "only the child's own assistant request should run");
    await assert.rejects(readdir(join(root, "session-extension-usage")), { code: "ENOENT" });
  } finally {
    await factory?.dispose();
    unregisterApiProviders(source);
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(root, { recursive: true, force: true });
  }
});
