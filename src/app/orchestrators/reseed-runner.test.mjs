import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { ReseedRunner } = await jiti.import("./reseed-runner.ts");

function deferred() {
  let resolve;
  const promise = new Promise((nextResolve) => {
    resolve = nextResolve;
  });
  return { promise, resolve };
}

const config = {
  reseed: { enabled: true },
  seed: {},
  inference: { seederModel: "session-default", seederThinking: "session-default" },
};

test("shutdown waits for an in-flight reseed before releasing its storage directory", async () => {
  const modelCall = deferred();
  let modelStarted = false;
  const runner = new ReseedRunner({
    config,
    seedStore: {
      load: async () => null,
      save: async () => {},
    },
    stateStore: {
      recordUsage: async () => {},
    },
    modelClient: {
      generateSeed: async () => {
        modelStarted = true;
        await modelCall.promise;
        return { seed: {} };
      },
    },
    taskQueue: {
      enqueue: async (_name, task) => task(),
    },
    logger: {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
    },
    fileHash: { hashFile: async () => "hash" },
    vcs: {
      getHeadCommit: async () => undefined,
      getWorkingTreeStatus: async () => [],
      getChangedFilesSinceCommit: async () => [],
      getDiffSummary: async () => undefined,
    },
    cwd: process.cwd(),
  });

  await runner.trigger({ reason: "initial_missing", changedFiles: [] });
  assert.equal(modelStarted, true);

  let shutdownFinished = false;
  const shutdown = runner.shutdown().then(() => {
    shutdownFinished = true;
  });
  await Promise.resolve();
  assert.equal(shutdownFinished, false);

  modelCall.resolve();
  await shutdown;
  assert.equal(shutdownFinished, true);
  assert.equal(runner.isRunning(), false);
});

test("shutdown aborts an in-flight generateSeed via signal and prevents stale seed saves", async () => {
  const started = deferred();
  const saved = [];
  let observedSignal;
  const runner = new ReseedRunner({
    config,
    seedStore: {
      load: async () => null,
      save: async (seed) => { saved.push(seed); },
    },
    stateStore: {
      recordUsage: async () => {},
    },
    modelClient: {
      generateSeed: ({ signal }) => {
        observedSignal = signal;
        started.resolve();
        return new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            const err = new Error("Model request aborted");
            err.name = "AbortError";
            reject(err);
          }, { once: true });
        });
      },
    },
    taskQueue: {
      enqueue: async (_name, task) => task(),
    },
    logger: {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
    },
    fileHash: { hashFile: async () => "hash" },
    vcs: {
      getHeadCommit: async () => undefined,
      getWorkingTreeStatus: async () => [],
      getChangedFilesSinceCommit: async () => [],
      getDiffSummary: async () => undefined,
    },
    cwd: process.cwd(),
  });

  await runner.trigger({ reason: "initial_missing", changedFiles: [] });
  await started.promise;
  assert.equal(observedSignal?.aborted, false);

  await runner.shutdown();
  assert.equal(observedSignal?.aborted, true);
  assert.equal(saved.length, 0);
  assert.equal(runner.isRunning(), false);
});
