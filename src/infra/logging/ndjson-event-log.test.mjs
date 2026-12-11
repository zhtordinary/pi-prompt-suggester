import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { NdjsonEventLog } = await jiti.import("./ndjson-event-log.ts");
const { ConsoleLogger } = await jiti.import("./console-logger.ts");

test("NdjsonEventLog defaults to retaining at most 300 recent entries", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "suggester-event-log-cap-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const log = new NdjsonEventLog(join(root, "events.ndjson"));

  for (let i = 0; i < 325; i += 1) {
    await log.append({
      at: new Date(1700000000000 + i * 1000).toISOString(),
      level: "info",
      message: "test.entry",
      meta: { seq: i },
    });
  }

  const recent = await log.readRecent(500);
  assert.equal(recent.length, 300);
  assert.equal(recent[0].meta.seq, 25);
  assert.equal(recent.at(-1).meta.seq, 324);
});

test("ConsoleLogger suppresses debug records from eventLog when configured at info level", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "suggester-console-logger-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const infoLogPath = join(root, "info-events.ndjson");
  const infoEventLog = new NdjsonEventLog(infoLogPath);
  const infoLogger = new ConsoleLogger("info", { eventLog: infoEventLog, mirrorToConsoleWhenNoUi: false });
  infoLogger.debug("debug.hidden", { secret: "x" });
  infoLogger.info("info.visible", { ok: true });
  await new Promise((resolve) => setTimeout(resolve, 25));
  const infoEntries = await infoEventLog.readRecent(10);
  assert.deepEqual(infoEntries.map((entry) => entry.message), ["info.visible"]);

  const debugLogPath = join(root, "debug-events.ndjson");
  const debugEventLog = new NdjsonEventLog(debugLogPath);
  const debugLogger = new ConsoleLogger("debug", { eventLog: debugEventLog, mirrorToConsoleWhenNoUi: false });
  debugLogger.debug("debug.visible", { ok: true });
  await new Promise((resolve) => setTimeout(resolve, 25));
  const debugEntries = await debugEventLog.readRecent(10);
  assert.deepEqual(debugEntries.map((entry) => entry.message), ["debug.visible"]);
});
