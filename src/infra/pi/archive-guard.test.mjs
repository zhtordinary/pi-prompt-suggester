import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { ArchiveGuard } = await createJiti(import.meta.url).import("./archive-guard.ts");
const request = (guard, action = "prepare", operationId = "archive-1", sessionId = "session-1") => {
  const event = { version: 1, action, operationId, sessionId, replies: [] };
  guard.handle(event);
  assert.equal(event.replies.length, 1);
  return event.replies[0];
};

test("archive fences new work but waits for the existing callback to finish", async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const holds = [], guard = new ArchiveGuard(() => "session-1", () => ({ status: "ready" }), held => holds.push(held));
  const active = guard.run(() => gate);
  const busy = request(guard);
  assert.equal(busy.participant, "pi-prompt-suggester");
  assert.equal(busy.status, "busy");
  let invoked = false;
  await guard.run(async () => { invoked = true; });
  assert.equal(invoked, false);
  assert.equal(request(guard, "release").status, "busy");
  assert.equal(request(guard, "prepare", "archive-2").reason, "another_archive_operation");
  release(); await active;
  assert.equal(request(guard).status, "ready");
  assert.equal(request(guard, "release").status, "ready");
  await guard.run(async () => { invoked = true; });
  assert.equal(invoked, true);
  assert.deepEqual(holds, [true, true, false]);
});

test("archive guard notifies once active work and observed background work settle", async () => {
  let release;
  let observed = { status: "busy", kind: "seeder", workId: "reseed-running" };
  const updates = [];
  const gate = new Promise(resolve => { release = resolve; });
  const guard = new ArchiveGuard(() => "session-1", () => observed, () => {}, op => updates.push(op));
  const active = guard.run(() => gate);
  assert.equal(request(guard).status, "busy");
  release(); await active;
  assert.deepEqual(updates, [], "must not emit while observed background work is still busy");
  observed = { status: "ready" };
  guard.notify();
  assert.deepEqual(updates, [{ id: "archive-1", sessionId: "session-1" }]);
});

test("unknown paid work remains blocked and a different session cannot acquire the fence", () => {
  const guard = new ArchiveGuard(() => "session-1", () => ({ status: "blocked", reason: "background_request_result_unknown" }), () => {});
  assert.equal(request(guard, "prepare", "archive-1", "session-2").reason, "archive_session_identity_mismatch");
  assert.equal(request(guard).reason, "background_request_result_unknown");
  assert.equal(request(guard, "release").status, "blocked");
  assert.equal(guard.held, true);
});
