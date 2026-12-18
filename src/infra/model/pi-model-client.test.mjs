import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { registerApiProvider, unregisterApiProviders } from "@earendil-works/pi-ai/compat";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { PiModelClient } = await jiti.import("./pi-model-client.ts");
const { ReseedRunner } = await jiti.import("../../app/orchestrators/reseed-runner.ts");
const { StalenessChecker } = await jiti.import("../../app/services/staleness-checker.ts");
const { computeConfigFingerprint } = await jiti.import("../../app/services/seed-metadata.ts");
const { TranscriptPromptContextBuilder } = await jiti.import("../../app/services/transcript-prompt-context-builder.ts");
const { CURRENT_GENERATOR_VERSION, SEEDER_PROMPT_VERSION, SUGGESTION_PROMPT_VERSION } = await jiti.import("../../domain/seed.ts");

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "reader-suggester-safety-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, "project"), outside = join(root, "outside");
  await mkdir(join(project, "docs"), { recursive: true });
  await mkdir(outside);
  await writeFile(join(project, "readme.md"), "public marker\n");
  await writeFile(join(project, ".env.test"), "synthetic-secret-marker\n");
  await writeFile(join(project, "private.pem"), "synthetic-key-marker\n");
  await writeFile(join(project, "auth.json"), "synthetic-auth-marker\n");
  await writeFile(join(outside, "outside.md"), "synthetic-outside-marker\n");
  await symlink(join(project, ".env.test"), join(project, "alias.md"));
  await symlink(outside, join(project, "external"));
  return project;
}

const noLog = { info() {}, debug() {}, warn() {}, error() {} };
const categoryFindings = Object.fromEntries(["vision", "architecture", "principles_guidelines"].map(key => [key, { found: false, rationale: "not in fixture", files: [] }]));
const seed = { projectIntentSummary: "fixture", objectivesSummary: "fixture", constraintsSummary: "fixture", principlesGuidelinesSummary: "fixture", implementationStatusSummary: "fixture", topObjectives: [], constraints: [], openQuestions: [], categoryFindings, keyFiles: [{ path: "readme.md", category: "other" }] };

test("seeder tools reject credentials and symlink escapes and report recoverable path errors", async (t) => {
  const project = await fixture(t);
  const client = new PiModelClient({ getContext: () => undefined }, noLog, project);
  assert.match(await client.executeSeederTool("read", { path: "readme.md" }), /public marker/);
  for (const file of [".env.test", "private.pem", "auth.json", "alias.md", "external/outside.md", "../outside/outside.md"]) {
    const result = await client.executeSeederTool("read", { path: file });
    assert.match(result, /Tool failed \(EPROJECTPATH\)/, file);
    assert.doesNotMatch(result, /synthetic-(?:secret|key|outside)-marker/);
  }
  const grep = await client.executeSeederTool("grep", { path: ".", pattern: "synthetic", glob: "**/*" });
  assert.doesNotMatch(grep, /synthetic-(?:secret|key|auth|outside)-marker/);
  assert.match(await client.executeSeederTool("read", { path: "docs" }), /Tool failed \(EISDIR\)/);
  assert.match(await client.executeSeederTool("read", { path: "missing" }), /Tool failed \(ENOENT\)/);
});

test("invalid model JSON and a directory read feed errors back to the seeder and recover", async (t) => {
  const project = await fixture(t);
  const key = Symbol.for("claude-bridge:activeStreamSimple"), previous = globalThis[key];
  t.after(() => { if (previous === undefined) delete globalThis[key]; else globalThis[key] = previous; });
  const responses = [JSON.stringify({ type: "unexpected" }), JSON.stringify({ type: "tool", tool: "read", arguments: { path: "docs" } }), JSON.stringify({ type: "final", seed })];
  const prompts = [], calls = [], settled = [];
  const accounting = { begin: async (_ctx, kind, provider, model) => { const call = { kind, provider, model, sessionId: "test", event: { usageEvent: { id: String(calls.length) } } }; calls.push(call); return call; },
    finish: async (call, data) => { settled.push({ call, data }); } };
  globalThis[key] = (_model, context) => {
    prompts.push(context.messages.map(message => message.content.map(block => block.text ?? "").join("")).join("\n"));
    const step = prompts.length;
    return { result: async () => ({ content: [{ type: "text", text: responses.shift() }],
      ...(step === 1 ? { serviceTier: "priority" } : step === 2 ? { response_service_tier: "priority" } : {}),
      usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 12, ...(step === 3 ? { response_service_tier: "default" } : {}) } }) };
  };
  const model = { api: "claude-bridge", provider: "fixture", id: "fixture" };
  const client = new PiModelClient({ getContext: () => ({ model, modelRegistry: { getAll: () => [model], getApiKeyAndHeaders: async () => ({ ok: true }) } }) }, noLog, project, accounting);
  const result = await client.generateSeed({ reseedTrigger: { reason: "manual", changedFiles: [] }, previousSeed: null });
  assert.equal(result.seed.projectIntentSummary, "fixture");
  assert.equal(prompts.length, 3);
  assert.equal(calls.length, 3); assert.equal(settled.length, 3);
  assert.ok(calls.every(call => call.kind === "seeder" && call.provider === "fixture" && call.model === "fixture"));
  assert.ok(settled.every(item => item.data.usage.totalTokens === 12));
  assert.deepEqual(settled.map(item => item.data.serviceTier), [undefined, "priority", "default"]);
  assert.match(prompts[1], /Invalid response: Invalid seeder response type/);
  assert.match(prompts[2], /Tool failed \(EISDIR\)/);
});

test("an existing seed cannot hash a sensitive path or an escaping symlink", async (t) => {
  const project = await fixture(t), hashed = [];
  const config = { seed: {}, reseed: { enabled: true }, inference: { seederModel: "session-default", seederThinking: "session-default" } };
  const checker = new StalenessChecker({ cwd: project, config,
    fileHash: { hashFile: async path => { hashed.push(path); return "fixture-hash"; } },
    vcs: { getDiffSummary: async () => undefined },
  });
  const existing = { configFingerprint: computeConfigFingerprint(config), generatorVersion: CURRENT_GENERATOR_VERSION,
    seederPromptVersion: SEEDER_PROMPT_VERSION, suggestionPromptVersion: SUGGESTION_PROMPT_VERSION,
    keyFiles: ["readme.md", "alias.md", "external/outside.md"].map(path => ({ path, hash: "fixture-hash" })) };
  const result = await checker.check(existing);
  assert.equal(result.stale, true);
  assert.deepEqual(result.trigger.changedFiles, ["alias.md", "external/outside.md"]);
  assert.deepEqual(hashed, [realpathSync(join(project, "readme.md"))]);
});

test("seed key files ignore directories, missing files, sensitive paths and symlink escapes", async (t) => {
  const project = await fixture(t), hashed = [];
  const runner = new ReseedRunner({
    cwd: project,
    config: { reseed: { enabled: true }, seed: {}, inference: { seederModel: "session-default", seederThinking: "session-default" } },
    fileHash: { hashFile: async path => { hashed.push(path); return "fixture-hash"; } },
  });
  const candidates = ["docs", ".env.test", "private.pem", "auth.json", "alias.md", "external/outside.md", "missing", "readme.md"].map(path => ({ path, category: "other", whyImportant: "fixture" }));
  const result = await runner.resolveKeyFiles(candidates);
  assert.deepEqual(result.map(file => file.path), ["readme.md"]);
  assert.deepEqual(hashed, [realpathSync(join(project, "readme.md"))]);
  await assert.rejects(runner.resolveKeyFiles(candidates.slice(0, -1)), /none could be resolved/);
});

test("an upstream failure with unknown dispatch stays unknown rather than not sent", async (t) => {
  const project = await fixture(t);
  const key = Symbol.for("claude-bridge:activeStreamSimple"), previous = globalThis[key];
  t.after(() => { if (previous === undefined) delete globalThis[key]; else globalThis[key] = previous; });
  const finished = [];
  const accounting = {
    begin: async (_ctx, kind, provider, model) => ({ kind, provider, model, sessionId: "test", event: { usageEvent: { id: "call-1" } } }),
    finish: async (call, data) => { finished.push({ call, data }); },
  };
  globalThis[key] = () => {
    throw new Error("503 Service Overloaded");
  };
  const model = { api: "claude-bridge", provider: "CPA GPT", id: "gpt-5.6-luna" };
  const client = new PiModelClient({ getContext: () => ({ model, modelRegistry: { getAll: () => [model], getApiKeyAndHeaders: async () => ({ ok: true }) } }) }, undefined, project, accounting);
  await assert.rejects(
    client.generateSeed({ reseedTrigger: { reason: "manual", changedFiles: [] }, previousSeed: null }),
    /503 Service Overloaded/,
  );
  assert.equal(finished.length, 1);
  assert.equal(finished[0].data.notSent, undefined);
  assert.equal(finished[0].data.unknown, true, "an upstream error does not prove the request was unsent");
});

test("a configured response speed reaches the provider payload", async (t) => {
  const project = await fixture(t), api = "fixture-speed", source = "suggester-speed-test";
  const model = { api, provider: "fixture", id: "speed-model" };
  const body = { model: model.id, service_tier: "priority", marker: true };
  const bodies = [];
  registerApiProvider({ api, stream: () => { throw new Error("not used"); },
    streamSimple: (actual, _context, options) => ({
      result: async () => {
        bodies.push(await options.onPayload(body, actual) ?? body);
        return { content: [{ type: "text", text: "offline fixture" }], stopReason: "end" };
      },
    }),
  }, source);
  t.after(() => unregisterApiProviders(source));
  const host = {
    getThinkingLevel: () => "low",
    events: { emit(channel, event) {
      assert.equal(channel, "pi-web:response-speed-tier:v1");
      assert.deepEqual([event.provider, event.modelId, event.serviceTier], ["fixture", "speed-model", "priority"]);
      event.tierOverride = event.mode === "ultrafast" ? "ultrafast" : event.mode === "standard" ? null : undefined;
    } },
  };
  const client = new PiModelClient({ getContext: () => ({
    model, modelRegistry: { getAll: () => [model], getApiKeyAndHeaders: async () => ({ ok: true }) },
  }) }, noLog, project, undefined, host);
  for (const responseSpeed of ["ultrafast", "standard", "default"]) {
    await client.completePrompt("fixture", undefined, { responseSpeed });
  }
  assert.deepEqual(bodies, [{ ...body, service_tier: "ultrafast" }, { model: model.id, marker: true }, body]);
});

test("transcript steering sends the bounded transcript to the provider", async (t) => {
  const project = await fixture(t), api = "fixture-transcript-window", source = "suggester-transcript-window";
  const model = { api, provider: "fixture", id: "transcript-model" };
  const providerRequests = [];
  registerApiProvider({
    api,
    stream: () => { throw new Error("not used"); },
    streamSimple: (_actual, context) => {
      providerRequests.push(context);
      return { result: async () => ({ content: [{ type: "text", text: "next suggestion" }], stopReason: "stop" }) };
    },
  }, source);
  t.after(() => unregisterApiProviders(source));

  const config = {
    suggestion: {
      transcriptMaxMessages: 2,
      transcriptMaxChars: 40,
      customInstruction: "",
      noSuggestionToken: "[no suggestion]",
      maxSuggestionChars: 200,
    },
    steering: { maxChangedExamples: 3 },
  };
  const user = (text) => ({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
  const assistant = (text) => ({
    role: "assistant", content: [{ type: "text", text }], api, provider: "fixture", model: model.id,
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } },
    stopReason: "stop", timestamp: Date.now(),
  });
  const context = new TranscriptPromptContextBuilder(config, {
    getActiveTranscript: () => ({
      systemPrompt: "fixture system",
      messages: [user("old message"), assistant("old answer"), user("latest user"), assistant("latest answer")],
      sessionId: "session",
    }),
  }).build(null, { recentChanged: [] });
  const client = new PiModelClient({ getContext: () => ({ model, modelRegistry: { getAll: () => [model], getApiKeyAndHeaders: async () => ({ ok: true }) } }) }, noLog, project);

  const result = await client.generateSuggestion(context);
  assert.equal(result.text, "next suggestion");
  assert.equal(providerRequests.length, 1);
  assert.equal(providerRequests[0].messages[0].role, "system");
  assert.equal(providerRequests[0].messages[0].content, "fixture system");
  const sentTranscript = providerRequests[0].messages.slice(1, -1);
  assert.equal(sentTranscript.length, 2);
  assert.doesNotMatch(JSON.stringify(sentTranscript), /old message|old answer/);
  assert.match(JSON.stringify(sentTranscript), /latest user|latest answer/);
  assert.match(providerRequests[0].messages.at(-1).content[0].text, /transcript/i);
});

test("a registered provider error cannot masquerade as an unsent registry failure", async (t) => {
  const project = await fixture(t), finished = [], api = "fixture-provider-error", source = "suggester-registry-test";
  let attempted = 0;
  registerApiProvider({ api, stream: () => { throw new Error("not used"); }, streamSimple: () => {
    attempted += 1;
    throw new Error(`No API provider registered for api: ${api}`);
  } }, source);
  t.after(() => unregisterApiProviders(source));
  const accounting = {
    begin: async () => ({ sessionId: "test", event: { usageEvent: { id: "ambiguous" } } }),
    finish: async (_call, data) => { finished.push(data); },
  };
  const model = { api, provider: "fixture", id: "fixture" };
  const client = new PiModelClient({ getContext: () => ({ model, modelRegistry: { getAll: () => [model], getApiKeyAndHeaders: async () => ({ ok: true }) } }) }, undefined, project, accounting);
  await assert.rejects(client.completePrompt("fixture"));
  assert.equal(attempted, 1);
  assert.equal(finished.length, 1);
  assert.equal(finished[0].notSent, undefined);
  assert.equal(finished[0].unknown, true);
});

test("an error response leaves the paid outcome unknown", async (t) => {
  const project = await fixture(t), finished = [], api = "fixture-error-response", source = "suggester-error-response";
  registerApiProvider({ api, stream: () => { throw new Error("not used"); }, streamSimple: () => ({
    result: async () => ({ content: [], stopReason: "error", errorMessage: "connection lost" }),
  }) }, source);
  t.after(() => unregisterApiProviders(source));
  const accounting = { begin: async () => ({ sessionId: "test", event: { usageEvent: { id: "ambiguous" } } }), finish: async (_call, value) => finished.push(value) };
  const model = { api, provider: "fixture", id: "fixture" };
  const client = new PiModelClient({ getContext: () => ({ model, modelRegistry: { getAll: () => [model], getApiKeyAndHeaders: async () => ({ ok: true }) } }) }, undefined, project, accounting);
  await client.completePrompt("fixture", undefined, undefined, undefined, undefined, { allowEmptyText: true });
  assert.deepEqual(finished, [{ unknown: true, reason: "request_failed" }]);
});

test("a provider absent from the registry is provably not sent", async (t) => {
  const project = await fixture(t), finished = [];
  const accounting = {
    begin: async () => ({ sessionId: "test", event: { usageEvent: { id: "unsupported" } } }),
    finish: async (_call, data) => { finished.push(data); },
  };
  const model = { api: "fixture-unregistered-api", provider: "fixture", id: "fixture" };
  const client = new PiModelClient({ getContext: () => ({ model, modelRegistry: { getAll: () => [model], getApiKeyAndHeaders: async () => ({ ok: true }) } }) }, undefined, project, accounting);
  const result = await client.completePrompt("fixture", undefined, undefined, undefined, undefined, { allowEmptyText: true });
  assert.equal(result.text, "");
  assert.equal(finished.length, 1);
  assert.equal(finished[0].notSent, true);
  assert.equal(finished[0].unknown, undefined);
});

test("generateSeed propagates AbortSignal to model calls and seeder grep/traversal", async (t) => {
  const project = await fixture(t);
  const key = Symbol.for("claude-bridge:activeStreamSimple"), previous = globalThis[key];
  t.after(() => { if (previous === undefined) delete globalThis[key]; else globalThis[key] = previous; });

  const controller = new AbortController();
  let observedSignal;
  const began = [];
  const accounting = {
    begin: async () => {
      const call = { sessionId: "test", event: { usageEvent: { id: `call-${began.length}` } } };
      began.push(call);
      return call;
    },
    finish: async () => {},
  };
  globalThis[key] = (_model, _context, options) => {
    observedSignal = options?.signal;
    return {
      result: () => new Promise((_resolve, reject) => {
        options?.signal?.addEventListener("abort", () => {
          const err = new Error("Aborted");
          err.name = "AbortError";
          reject(err);
        }, { once: true });
      }),
    };
  };

  const model = { api: "claude-bridge", provider: "fixture", id: "fixture" };
  const client = new PiModelClient(
    { getContext: () => ({ model, modelRegistry: { getAll: () => [model], getApiKeyAndHeaders: async () => ({ ok: true }) } }) },
    noLog,
    project,
    accounting,
  );

  const pending = client.generateSeed({
    reseedTrigger: { reason: "manual", changedFiles: [] },
    previousSeed: null,
    signal: controller.signal,
  });
  await new Promise((resolve) => setTimeout(resolve, 15));
  controller.abort();
  await assert.rejects(pending, (err) => err?.name === "AbortError");
  assert.equal(observedSignal?.aborted, true);

  const toolController = new AbortController();
  toolController.abort();
  await assert.rejects(
    client.executeSeederTool("grep", { path: ".", pattern: "public" }, toolController.signal),
    (err) => err?.name === "AbortError",
  );
  await assert.rejects(
    client.executeSeederTool("find", { path: ".", pattern: "*" }, toolController.signal),
    (err) => err?.name === "AbortError",
  );
});
