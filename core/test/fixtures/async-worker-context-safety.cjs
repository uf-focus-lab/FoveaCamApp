// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc; MIT license.
// Kept as CommonJS so the exact same fixture runs under Node and Electron's
// ELECTRON_RUN_AS_NODE runtime, without requiring a bundler or TS loader.
const assert = require("node:assert/strict");
const { Worker } = require("node:worker_threads");
const { resolve } = require("node:path");
const addon = process.env.FOVEA_ASYNC_TEST_ADDON
  ? resolve(process.env.FOVEA_ASYNC_TEST_ADDON)
  : require.resolve("core");
const core = require(addon);
const rounds = 16;
const queuedPerWorker = 8;
const rss = [];
let terminated = 0;
let liveChecks = 0;
let rejections = 0;
let interruptedCompletions = 0;
let sentinelRejections = 0;

function matrix(side, fill) {
  return Object.assign(new Uint8Array(side * side).fill(fill), {
    shape: [side, side], channels: 1,
  });
}

async function checkLive(fill) {
  const input = matrix(32, fill);
  const actual = await core.Vision.gaussianAsync(input, 5);
  assert(actual instanceof Uint8Array);
  assert.deepEqual(actual.shape, [32, 32]);
  assert.equal(actual.channels, 1);
  assert(actual.every((v) => v === fill), "surviving env's async Mat is byte-correct");
  assert(input.every((v) => v === fill), "zero-copy input remains read-only");
  liveChecks++;
}

async function checkRejection() {
  await assert.rejects(core.Vision.gaussianAsync(matrix(8, 19), 4));
  rejections++;
}

async function checkSentinelRejection(property) {
  const input = matrix(32, 23);
  const sentinel = new Error(`${property} completion sentinel`);
  const previous = Object.getOwnPropertyDescriptor(Uint8Array.prototype, property);
  const throwSentinel = () => { throw sentinel; };
  Object.defineProperty(Uint8Array.prototype, property, {
    configurable: true,
    ...(property === "shape" ? { set: throwSentinel } : { get: throwSentinel }),
  });
  try {
    await assert.rejects(core.Vision.gaussianAsync(input, 5), (error) => error === sentinel);
    sentinelRejections++;
  } finally {
    if (previous) Object.defineProperty(Uint8Array.prototype, property, previous);
    else delete Uint8Array.prototype[property];
  }
}

const workerCode = String.raw`
  const { parentPort, workerData } = require("node:worker_threads");
  const core = require(workerData.addon);
  const input = Object.assign(new Uint8Array(2048 * 2048).fill(23), {
    shape: [2048, 2048], channels: 1,
  });
  let completed = 0;
  for (let i = 0; i < workerData.queued; i++) {
    core.Vision.gaussianAsync(input, workerData.invalid ? 62 : 63)
      .then(() => completed++, () => completed++);
  }
  // Never yield to JS callbacks after the queue acknowledgement. Whether the
  // native blur is running, queued, or already finished, its JS completion is
  // guaranteed pending when the parent terminates this environment. This is
  // synchronization, not a sleep chosen to race native computation.
  parentPort.postMessage({ queued: workerData.queued, completed });
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
`;

async function stopPending(invalid) {
  const worker = new Worker(workerCode, {
    eval: true, workerData: { addon, queued: queuedPerWorker, invalid },
  });
  await new Promise((resolveReady, reject) => {
    worker.once("error", reject);
    worker.once("exit", (code) => reject(new Error(`worker exited before acknowledgement: ${code}`)));
    worker.once("message", (msg) => {
      try {
        assert.equal(msg.queued, queuedPerWorker);
        assert.equal(msg.completed, 0);
        resolveReady();
      } catch (error) { reject(error); }
    });
  });
  // A live environment must continue resolving Mat results while another env
  // is shutting down; a process-global "closing" flag would fail this check.
  await Promise.all([
    worker.terminate().then((code) => {
      assert.equal(code, 1, "forced termination retains normal Worker exit semantics");
      terminated++;
    }),
    checkLive(31),
  ]);
  await checkLive(47);
  rss.push(process.memoryUsage().rss);
}

const completionWorkerCode = String.raw`
  const { parentPort, workerData } = require("node:worker_threads");
  const core = require(workerData.addon);
  const input = Object.assign(new Uint8Array(32 * 32).fill(23), {
    shape: [32, 32], channels: 1,
  });
  const interrupt = () => {
    parentPort.postMessage({ interrupted: workerData.property });
    Atomics.wait(new Int32Array(workerData.gate), 0, 0);
  };
  Object.defineProperty(Uint8Array.prototype, workerData.property, {
    configurable: true,
    ...(workerData.property === "shape" ? { set: interrupt } : { get: interrupt }),
  });
  void core.Vision.gaussianAsync(input, 5);
`;

async function stopDuringCompletion(property) {
  const worker = new Worker(completionWorkerCode, {
    eval: true,
    workerData: { addon, property, gate: new SharedArrayBuffer(4) },
  });
  await new Promise((resolveReady, reject) => {
    worker.once("error", reject);
    worker.once("exit", (code) => reject(new Error(`worker exited before ${property}: ${code}`)));
    worker.once("message", (msg) => {
      try {
        assert.equal(msg.interrupted, property);
        resolveReady();
      } catch (error) { reject(error); }
    });
  });
  // The shape setter runs inside result conversion; the then getter runs
  // inside Promise settlement. Terminate only after entering the selected JS call.
  await Promise.all([
    worker.terminate().then((code) => {
      assert.equal(code, 1, `${property} interruption retains normal Worker exit semantics`);
      interruptedCompletions++;
    }),
    checkLive(61),
  ]);
  await checkLive(79);
}

(async () => {
  await checkLive(17);
  await checkRejection();
  for (let i = 0; i < rounds; i++) await stopPending(i % 4 === 3);
  await checkRejection();
  for (const property of ["shape", "then"]) {
    await checkSentinelRejection(property);
    await stopDuringCompletion(property);
  }
  core.cleanup();
  console.log(JSON.stringify({
    runtime: process.versions.electron ? `electron-${process.versions.electron}` : `node-${process.versions.node}`,
    terminated, pendingTasks: terminated * queuedPerWorker, liveChecks, rejections,
    interruptedCompletions, sentinelRejections,
    rssFirstBytes: rss[0], rssLastBytes: rss.at(-1), rssPeakBytes: Math.max(...rss),
  }));
  // Deliberately allow natural process exit: dangling native work/cleanup
  // handles must fail the outer watchdog rather than being hidden by exit().
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
