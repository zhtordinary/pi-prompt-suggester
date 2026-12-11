import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { link, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { acquireSessionLifecycleLease } = await jiti.import("./session-lifecycle-lease.ts");
const { SessionStateStore } = await jiti.import("./session-state-store.ts");

function deferred() {
  let resolve;
  const promise = new Promise((nextResolve) => {
    resolve = nextResolve;
  });
  return { promise, resolve };
}

function createFakeSessionManager(root, sessionId, options = {}) {
  const entries = options.entries ? [...options.entries] : [];
  let branch = options.branch ? [...options.branch] : [...entries];
  let leafId = options.leafId ?? (branch.at(-1)?.id ?? null);
  const sessionFile = options.ephemeral ? undefined : join(root, "sessions", `${sessionId}.jsonl`);
  return {
    setLeaf(nextLeafId, nextBranch) {
      leafId = nextLeafId;
      if (nextBranch) branch = [...nextBranch];
    },
    pushEntry(entry) {
      entries.push(entry);
      branch.push(entry);
      leafId = entry.id;
    },
    getEntries: () => entries,
    getBranch: () => branch,
    getSessionFile: () => sessionFile,
    getSessionId: () => sessionId,
    getLeafId: () => leafId,
    getCwd: () => root,
  };
}

test("acquireSessionLifecycleLease coordinates shared and exclusive leases and rejects unsafe paths", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "suggester-lease-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const shared1 = acquireSessionLifecycleLease(root, "session-1", "shared");
  const shared2 = acquireSessionLifecycleLease(root, "session-1", "shared");
  assert.throws(() => acquireSessionLifecycleLease(root, "session-1", "exclusive"), { code: "ELOCKED" });
  shared1();
  assert.throws(() => acquireSessionLifecycleLease(root, "session-1", "exclusive"), { code: "ELOCKED" });
  shared2();
  shared2();

  const exclusive = acquireSessionLifecycleLease(root, "session-1", "exclusive");
  assert.throws(() => acquireSessionLifecycleLease(root, "session-1", "shared"), { code: "ELOCKED" });
  exclusive();

  const sharedAgain = acquireSessionLifecycleLease(root, "session-1", "shared");
  sharedAgain();

  const lockFile = join(root, "session-lifecycle-locks", `${createHash("sha256").update("session-1").digest("hex")}.sqlite`);
  const hardlink = join(root, "hardlink.sqlite");
  await link(lockFile, hardlink);
  assert.throws(() => acquireSessionLifecycleLease(root, "session-1", "shared"), /single-link/);
  await rm(hardlink);

  const other = join(root, "other-dir");
  await mkdir(other);
  const symlinkRoot = await mkdtemp(join(tmpdir(), "suggester-lease-sym-"));
  t.after(() => rm(symlinkRoot, { recursive: true, force: true }));
  await symlink(other, join(symlinkRoot, "session-lifecycle-locks"));
  assert.throws(() => acquireSessionLifecycleLease(symlinkRoot, "session-1", "shared"), /physical/);
});

test("SessionStateStore does not create empty directories on clean load and creates metadata on save", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "suggester-state-lazy-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectStorage = join(root, "prompt-suggester-project");
  const manager = createFakeSessionManager(root, "session-clean");
  const store = new SessionStateStore(root, () => manager, projectStorage);

  const initial = await store.load();
  assert.equal(initial.suggestionUsage.calls, 0);
  await assert.rejects(readdir(projectStorage), { code: "ENOENT" });

  manager.pushEntry({ id: "leaf-1", parentId: null, type: "message" });
  await store.save({
    ...initial,
    lastSuggestion: { text: "next step", shownAt: "2026-11-27T00:00:00.000Z", turnId: "leaf-1" },
  });

  const sessionDir = join(projectStorage, "sessions", "session-clean");
  const meta = JSON.parse(await readFile(join(sessionDir, "meta.json"), "utf8"));
  assert.equal(meta.sessionId, "session-clean");
  const loaded = await store.load();
  assert.equal(loaded.lastSuggestion?.text, "next step");
});

test("SessionStateStore imports legacy session entries once on load", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "suggester-state-legacy-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectStorage = join(root, "prompt-suggester-project");
  const manager = createFakeSessionManager(root, "session-legacy", {
    entries: [
      {
        id: "e1",
        parentId: null,
        type: "custom",
        customType: "suggester-state",
        data: { lastSuggestion: { text: "legacy text", shownAt: "2026-11-20T00:00:00.000Z", turnId: "e1" }, steeringHistory: [] },
      },
      {
        id: "e2",
        parentId: "e1",
        type: "custom",
        customType: "suggester-usage",
        data: { kind: "suggester", usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 12, costTotal: 0 } },
      },
    ],
  });
  const store = new SessionStateStore(root, () => manager, projectStorage);
  const loaded = await store.load();
  assert.equal(loaded.lastSuggestion?.text, "legacy text");
  assert.equal(loaded.suggestionUsage.totalTokens, 12);
  const meta = JSON.parse(await readFile(join(projectStorage, "sessions", "session-legacy", "meta.json"), "utf8"));
  assert.equal(meta.legacyMigration.importedLegacyEntries, true);
});

test("SessionStateStore drains in-flight writes before shutdown and drops late writes without recreating deleted dirs", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "suggester-state-shutdown-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectStorage = join(root, "prompt-suggester-project");
  const manager = createFakeSessionManager(root, "session-drain", {
    entries: [{ id: "leaf-1", parentId: null, type: "message" }],
  });
  const gate = deferred();
  let entered;
  const hookEntered = new Promise((resolve) => { entered = resolve; });
  const store = new SessionStateStore(root, () => manager, projectStorage, async () => {
    entered();
    await gate.promise;
  });

  const recording = store.recordUsage("suggester", {
    inputTokens: 10,
    outputTokens: 5,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 15,
    costTotal: 0,
  });
  await hookEntered;

  let shutdownDone = false;
  const shuttingDown = store.shutdown().then(() => {
    shutdownDone = true;
  });
  await Promise.resolve();
  assert.equal(shutdownDone, false);

  gate.resolve();
  await Promise.all([recording, shuttingDown]);
  assert.equal(shutdownDone, true);

  const sessionDir = join(projectStorage, "sessions", "session-drain");
  await rm(sessionDir, { recursive: true, force: true });

  await store.save({
    stateVersion: 9,
    lastSuggestion: { text: "late", shownAt: "2026-11-27T00:00:00.000Z", turnId: "leaf-1" },
    steeringHistory: [],
    suggestionUsage: { calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, costTotal: 0 },
    seederUsage: { calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, costTotal: 0 },
    turnsSinceLastStalenessCheck: 0,
  });
  await store.recordUsage("seeder", {
    inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 2, costTotal: 0,
  });
  await store.load();
  await assert.rejects(readdir(sessionDir), { code: "ENOENT" });
});

test("SessionStateStore prunes older linear interaction snapshots and caps persisted steering prompt sizes", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "suggester-state-prune-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectStorage = join(root, "prompt-suggester-project");
  const manager = createFakeSessionManager(root, "session-prune");
  const store = new SessionStateStore(root, () => manager, projectStorage);

  const hugePrompt = "x".repeat(4000);
  let prevId = null;
  for (let i = 1; i <= 24; i += 1) {
    const id = `leaf-${String(i).padStart(2, "0")}`;
    manager.pushEntry({ id, parentId: prevId, type: "message" });
    prevId = id;
    await store.save({
      stateVersion: 9,
      lastSuggestion: { text: `suggestion-${i}`, shownAt: "2026-11-27T00:00:00.000Z", turnId: id },
      steeringHistory: [{
        turnId: id,
        suggestedPrompt: `suggestion-${i}`,
        actualUserPrompt: hugePrompt,
        classification: "changed_course",
        similarity: 0.1,
        timestamp: "2026-11-27T00:00:00.000Z",
      }],
      suggestionUsage: { calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, costTotal: 0 },
      seederUsage: { calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, costTotal: 0 },
      turnsSinceLastStalenessCheck: 0,
    });
  }

  const interactionDir = join(projectStorage, "sessions", "session-prune", "interaction");
  const files = (await readdir(interactionDir)).filter((name) => name.endsWith(".json"));
  assert.ok(files.length <= 16, `expected <= 16 snapshots, got ${files.length}`);
  assert.ok(files.includes("leaf-24.json"), "latest leaf snapshot must be kept");

  const persisted = JSON.parse(await readFile(join(interactionDir, "leaf-24.json"), "utf8"));
  assert.equal(persisted.steeringHistory[0].actualUserPrompt.length, 500);
  assert.ok(persisted.steeringHistory[0].actualUserPrompt.endsWith("…"));
});

test("SessionStateStore prioritizes branch tips over superseded linear ancestors when pruning", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "suggester-state-branch-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectStorage = join(root, "prompt-suggester-project");
  const manager = createFakeSessionManager(root, "session-branch");
  const store = new SessionStateStore(root, () => manager, projectStorage);

  const emptyUsage = { calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, costTotal: 0 };
  const makeState = (id) => ({
    stateVersion: 9,
    lastSuggestion: { text: `suggestion-${id}`, shownAt: "2026-11-27T00:00:00.000Z", turnId: id },
    steeringHistory: [],
    suggestionUsage: emptyUsage,
    seederUsage: emptyUsage,
    turnsSinceLastStalenessCheck: 0,
  });

  manager.pushEntry({ id: "root-msg", parentId: null, type: "message" });
  await store.save(makeState("root-msg"));

  manager.pushEntry({ id: "branch-a-tip", parentId: "root-msg", type: "message" });
  await store.save(makeState("branch-a-tip"));

  // Switch back to root-msg and advance branch B for 24 turns.
  let prevId = "root-msg";
  manager.setLeaf(prevId, [{ id: "root-msg", parentId: null, type: "message" }]);
  for (let i = 1; i <= 24; i += 1) {
    const id = `branch-b-${String(i).padStart(2, "0")}`;
    manager.pushEntry({ id, parentId: prevId, type: "message" });
    prevId = id;
    await store.save(makeState(id));
  }

  const interactionDir = join(projectStorage, "sessions", "session-branch", "interaction");
  const files = (await readdir(interactionDir)).filter((name) => name.endsWith(".json"));
  assert.ok(files.length <= 16, `expected <= 16 snapshots, got ${files.length}`);
  assert.ok(files.includes("branch-a-tip.json"), "side branch tip must be retained");
  assert.ok(files.includes("branch-b-24.json"), "current leaf must be retained");
});

test("SessionStateStore preserves legacy usage.json migration without existing meta.json", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "suggester-state-usage-only-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectStorage = join(root, "prompt-suggester-project");
  const usageFile = join(projectStorage, "sessions", "session-usage", "usage.json");
  await mkdir(join(projectStorage, "sessions", "session-usage"), { recursive: true });
  await writeFile(usageFile, JSON.stringify({
    schemaVersion: 1,
    suggestionUsage: { calls: 1, inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 12, costTotal: 0 },
    seederUsage: { calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, costTotal: 0 },
    updatedAt: "2026-11-27T00:00:00.000Z",
  }));
  const manager = createFakeSessionManager(root, "session-usage");
  const store = new SessionStateStore(root, () => manager, projectStorage);
  const loaded = await store.load();
  assert.equal(loaded.suggestionUsage.calls, 1);
  const meta = JSON.parse(await readFile(join(projectStorage, "sessions", "session-usage", "meta.json"), "utf8"));
  assert.equal(meta.sessionId, "session-usage");
});
