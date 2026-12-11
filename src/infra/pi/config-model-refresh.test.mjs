import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { FileConfigLoader } = await jiti.import("../../config/loader.ts");
const { getSuggesterStoragePaths } = await jiti.import("../storage/suggester-paths.ts");
const { withConfigLock } = await jiti.import("../storage/config-lock.ts");

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "suggester-model-settings-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, "project"), agent = join(root, "agent");
  await mkdir(project); await mkdir(agent);
  return { root, project, agent, paths: getSuggesterStoragePaths(project, agent, root) };
}

test("read-only refresh uses the current global model and preserves project overrides without rewriting files", async (t) => {
  const f = await fixture(t);
  await mkdir(join(f.agent, "prompt-suggester"), { recursive: true });
  await mkdir(f.paths.projectDir, { recursive: true });
  await writeFile(f.paths.userConfigPath, JSON.stringify({ schemaVersion: 8, inference: { suggesterModel: "a/first", seederModel: "a/first" } }));
  await writeFile(f.paths.projectConfigPath, JSON.stringify({ schemaVersion: 8, inference: { seederModel: "b/project" } }));
  const loader = new FileConfigLoader(f.project, f.agent, f.root);
  const first = await loader.load({ readOnly: true });
  assert.equal(first.inference.suggesterModel, "a/first");
  assert.equal(first.inference.seederModel, "b/project");
  await writeFile(f.paths.userConfigPath, JSON.stringify({ inference: { suggesterModel: "a/second", seederModel: "a/second", suggesterResponseSpeed: "ultrafast" } }));
  const before = await readFile(f.paths.userConfigPath, "utf8");
  const second = await loader.load({ readOnly: true });
  assert.equal(second.inference.suggesterModel, "a/second");
  assert.equal(second.inference.seederModel, "b/project");
  assert.equal(second.inference.suggesterResponseSpeed, "ultrafast");
  assert.equal(second.inference.seederResponseSpeed, "default");
  assert.equal(await readFile(f.paths.userConfigPath, "utf8"), before);
});

test("plugin configuration writes and Reader resource transactions share one exclusive lock", async (t) => {
  const f = await fixture(t), file = join(f.agent, "config.json");
  await writeFile(file, "{}\n");
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let entered;
  const started = new Promise((resolve) => { entered = resolve; });
  const task = withConfigLock(file, async (assertOwned) => { entered(); await gate; await assertOwned(); });
  await started;
  await assert.rejects(mkdir(`${file}.lock`), (error) => error.code === "EEXIST");
  release(); await task;
  await mkdir(`${file}.lock`);
  try { await assert.rejects(withConfigLock(file, async () => {}), /being modified/); } finally { await rm(`${file}.lock`, { recursive: true }); }
});
