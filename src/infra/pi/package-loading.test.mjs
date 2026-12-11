import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { DefaultResourceLoader, SettingsManager } from "@earendil-works/pi-coding-agent";

const packageDir = dirname(dirname(dirname(dirname(fileURLToPath(import.meta.url)))));

async function load(t, packages) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-suggester-package-test-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const legacy = {
    name: "prompt-suggester",
    builtin: true,
    replaceable: true,
    factory: (pi) => {
      pi.registerCommand("suggester", { description: "legacy", handler: async () => {} });
      pi.registerCommand("suggesterSettings", { description: "legacy", handler: async () => {} });
    },
  };
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir: join(cwd, "agent"),
    settingsManager: SettingsManager.inMemory({ packages }),
    extensionFactories: [legacy],
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await loader.reload();
  const result = loader.getExtensions();
  assert.deepEqual(result.errors, []);
  return result.extensions;
}

test("the local package replaces the older Reader built-in without duplicate commands", async (t) => {
  const extensions = await load(t, [packageDir]);
  assert.equal(extensions.length, 1);
  assert.match(extensions[0].path, /pi-prompt-suggester|independent-prompt-suggester/);
  assert.notEqual(extensions[0].path, "builtin:prompt-suggester");
  for (const name of ["suggester", "suggesterSettings"]) {
    assert.equal(extensions.filter((extension) => extension.commands.has(name)).length, 1, name);
  }
});

test("the older Reader built-in remains available when the package is absent", async (t) => {
  const extensions = await load(t, []);
  assert.deepEqual(extensions.map((extension) => extension.path), ["builtin:prompt-suggester"]);
});
