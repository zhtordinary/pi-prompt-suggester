import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const commandPaths = [
  "commands/model-selector.ts",
  "commands/settings-ui.ts",
  "commands/ab-testing.ts",
];

for (const relativePath of commandPaths) {
  test(`${relativePath} uses standard extension dialog requests`, async () => {
    const source = await readFile(new URL(relativePath, import.meta.url), "utf8");
    assert.doesNotMatch(source, /ui\.custom/);
    assert.match(source, /ui\.select|ui\.input|ui\.editor/);
  });
}
