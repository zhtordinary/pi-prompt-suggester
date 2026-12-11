import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { SessionStartOrchestrator } = await jiti.import("./session-start.ts");

test("session startup restores saved suggestions and usage without generating or rewriting state", async () => {
  const state = { lastSuggestion: { text: "saved suggestion" }, suggestionUsage: { calls: 2 }, seederUsage: { calls: 1 } };
  const calls = [];
  const orchestrator = new SessionStartOrchestrator({
    stateStore: { load: async () => state, save: assert.fail },
    suggestionSink: {
      setUsage: async value => calls.push(["usage", value]),
      showSuggestion: async (...args) => calls.push(["restore", ...args]),
    },
  });
  await orchestrator.handle();
  assert.deepEqual(calls, [["usage", { suggester: state.suggestionUsage, seeder: state.seederUsage }],
    ["restore", "saved suggestion", { restore: true }]]);
});

test("a session without saved suggestions does not synthesize a historical turn", async () => {
  let usageRestored = false;
  await new SessionStartOrchestrator({
    stateStore: { load: async () => ({ suggestionUsage: {}, seederUsage: {} }), save: assert.fail },
    suggestionSink: { setUsage: async () => { usageRestored = true; }, showSuggestion: assert.fail },
  }).handle();
  assert.equal(usageRestored, true);
});
