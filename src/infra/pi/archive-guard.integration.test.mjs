import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { default: suggester, ARCHIVE_GUARD_PROTOCOL } = await jiti.import("../../index.ts");
const { acquireSessionLifecycleLease } = await jiti.import("./session-lifecycle-lease.ts");

test("the actual suggester holds its lifecycle lease and answers the archive barrier", async (t) => {
  assert.equal(ARCHIVE_GUARD_PROTOCOL, "pi-prompt-suggester:archive-guard:v1");
  const root = await mkdtemp(join(tmpdir(), "suggester-archive-integration-"));
  const before = process.env.PI_CODING_AGENT_DIR;
  const agent = join(root, "agent"), project = join(root, "project");
  await mkdir(agent); await mkdir(project);
  process.env.PI_CODING_AGENT_DIR = agent;
  t.after(async () => { if (before === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = before; await rm(root, { recursive: true, force: true }); });
  const handlers = {}, bus = createEventBus();
  const pi = { events: bus, on: (name, fn) => { handlers[name] = fn; }, registerShortcut() {}, registerCommand() {},
    getThinkingLevel: () => "off", appendEntry() { throw new Error("unexpected session write"); }, sendMessage() {} };
  const manager = { getSessionId: () => "session-1", getSessionFile: () => join(root, "session.jsonl"),
    getEntries: () => [], getBranch: () => [], getLeafId: () => null, getCwd: () => project };
  const ctx = { cwd: project, hasUI: false, sessionManager: manager };
  suggester(pi);
  await handlers.session_start({}, ctx);
  assert.throws(() => acquireSessionLifecycleLease(agent, "session-1", "exclusive"), { code: "ELOCKED" });
  const request = action => { const event = { version: 1, action, operationId: "archive-1", sessionId: "session-1", replies: [] }; bus.emit("pi-web:archive-barrier:v1", event); return event.replies; };
  assert.deepEqual(request("prepare"), [{ participant: "pi-prompt-suggester", status: "ready" }]);
  assert.deepEqual(request("release"), [{ participant: "pi-prompt-suggester", status: "ready" }]);
  const updates = [];
  bus.on("pi-web:archive-barrier-update:v1", event => updates.push(event));
  const pending = handlers.input({ text: "next prompt", source: "interactive" }, ctx);
  assert.equal(request("prepare")[0].status, "busy");
  assert.deepEqual(updates, []);
  await pending;
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(request("prepare")[0].status, "ready");
  assert.equal(updates.some(event => event.participant === "pi-prompt-suggester" && event.operationId === "archive-1" && event.sessionId === "session-1"), true);
  assert.deepEqual(request("release"), [{ participant: "pi-prompt-suggester", status: "ready" }]);
  await handlers.session_shutdown({}, ctx);
  const exclusive = acquireSessionLifecycleLease(agent, "session-1", "exclusive"); exclusive();
});
