import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { PiSuggestionSink, refreshSuggesterUi } = await createJiti(import.meta.url).import("./ui-adapter.ts");

function fixture({ displayMode = "ghost", withEditorSuggestion = true } = {}) {
  const suggestions = [];
  const widgets = [];
  const extensionUsages = [];
  const statuses = [];
  const ui = {
    setStatus(key, text) { statuses.push({ key, text }); },
    setWidget(key, content) { widgets.push({ key, content }); },
    setExtensionUsage(key, value) { extensionUsages.push({ key, value }); },
    ...(withEditorSuggestion ? { setEditorSuggestion(value) { suggestions.push(value); } } : {}),
  };
  let suggestion = "继续检查";
  let epoch = 1;
  let generationStatus;
  const runtime = {
    getContext: () => ({ hasUI: true, ui }),
    getEpoch: () => epoch,
    suggestionDisplayMode: displayMode,
    getSuggestion: () => suggestion,
    getGenerationStatus: () => generationStatus,
    setGenerationStatus: (status, generationId) => {
      if (generationId !== undefined && generationId !== epoch) return;
      generationStatus = status;
    },
    getPanelSuggestionStatus: () => undefined,
    getPanelUsageStatus: () => undefined,
    setPanelUsageStatus() {},
    getExtensionUsage: () => undefined,
    setExtensionUsage() {},
    getPanelLogStatus: () => undefined,
    showPanelStatus: false,
    showUsageInPanel: false,
  };
  return { runtime, suggestions, widgets, extensionUsages, statuses, setEpoch: (value) => { epoch = value; }, clear: () => { suggestion = undefined; } };
}

test("ghost suggestions use the optional host interface and clear it", () => {
  const item = fixture();
  refreshSuggesterUi(item.runtime);
  item.clear();
  refreshSuggesterUi(item.runtime);
  assert.deepEqual(item.suggestions, ["继续检查", undefined]);
});

test("a host without the optional interface remains supported", () => {
  const item = fixture({ withEditorSuggestion: false });
  assert.doesNotThrow(() => refreshSuggesterUi(item.runtime));
});

test("Reader hosts receive extension usage outside the bottom widget", () => {
  const item = fixture();
  item.runtime.showUsageInPanel = false;
  item.runtime.getExtensionUsage = () => ({
    label: "suggester usage",
    inputTokens: 474000,
    outputTokens: 12000,
    cacheReadTokens: 29000,
    cacheWriteTokens: 0,
    cost: 0,
    calls: 10,
    model: "fixture-model",
  });
  refreshSuggesterUi(item.runtime);
  assert.deepEqual(item.extensionUsages.at(-1), {
    key: "pi-prompt-suggester",
    value: {
      label: "suggester usage",
    inputTokens: 474000,
    outputTokens: 12000,
    cacheReadTokens: 29000,
    cacheWriteTokens: 0,
    cost: 0,
    calls: 10,
      model: "fixture-model",
    },
  });
  assert.deepEqual(item.widgets.at(-1), { key: "suggester-panel", content: undefined });
});

test("widget mode clears the host suggestion and retains the widget", () => {
  const item = fixture({ displayMode: "widget" });
  refreshSuggesterUi(item.runtime);
  assert.deepEqual(item.suggestions, [undefined]);
  assert.equal(item.widgets.at(-1).key, "suggester-panel");
  assert.equal(typeof item.widgets.at(-1).content, "function");
});

test("generation status is visible, survives refresh, and stale work cannot overwrite a newer turn", async () => {
  const item = fixture();
  const sink = new PiSuggestionSink(item.runtime);
  await sink.setGenerationStatus("generating", 1);
  const lastSuggestionStatus = () => item.statuses.filter((entry) => entry.key === "suggester").at(-1);
  assert.deepEqual(lastSuggestionStatus(), { key: "suggester", text: "✦ prompt suggestion: generating…" });
  refreshSuggesterUi(item.runtime);
  assert.deepEqual(lastSuggestionStatus(), { key: "suggester", text: "✦ prompt suggestion: generating…" });
  item.setEpoch(2);
  await sink.setGenerationStatus("failed", 1);
  assert.deepEqual(lastSuggestionStatus(), { key: "suggester", text: "✦ prompt suggestion: generating…" });
  await sink.setGenerationStatus("failed", 2);
  assert.deepEqual(lastSuggestionStatus(), { key: "suggester", text: "⚠ prompt suggestion: failed" });
  await sink.setGenerationStatus(undefined, 2);
  assert.deepEqual(lastSuggestionStatus(), { key: "suggester", text: undefined });
});
