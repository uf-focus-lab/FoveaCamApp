// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Workers load the addon while others end, again and again: none waits for another for good.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Worker, isMainThread } from "node:worker_threads";

const LANES = 6, WORKERS = 40, WITHIN_MS = 90_000;

if (!isMainThread) await import("core");
else if (process.argv[2] === "churn") {
  await import("core");
  await Promise.all(Array.from({ length: LANES }, async () => {
    for (let i = 0; i < WORKERS; i++)
      await new Promise((ended, failed) => new Worker(fileURLToPath(import.meta.url)).on("exit", ended).on("error", failed));
  }));
  process.exit(0);
} else {
  // A deadlock takes the JS thread along: another process has to see it.
  const child = fork(fileURLToPath(import.meta.url), ["churn"]);
  const from = performance.now(), watchdog = setTimeout(() => child.kill("SIGKILL"), WITHIN_MS);
  const [code, signal] = await new Promise<[number | null, string | null]>((done) => child.on("exit", (...end) => done(end)));
  clearTimeout(watchdog);
  assert(code === 0, `${LANES * WORKERS} workers: ended with ${signal ?? code} after ${Math.round(performance.now() - from)} ms`);
  console.log(`125-worker-churn: ${LANES * WORKERS} workers in ${Math.round(performance.now() - from)} ms OK.`);
}
