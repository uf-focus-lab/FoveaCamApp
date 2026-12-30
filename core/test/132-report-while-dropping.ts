// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// A thread reports the graph while others advertise and drop their pipes: a row stands for a
// pipe that lives until it is read.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Worker, isMainThread, workerData } from "node:worker_threads";
import { Pipe, installCrashHandler } from "core";
import * as Graph from "core/Graph";

const THREADS = 3, FOR_MS = 1500;

if (!isMainThread) {
  const id = `dropped/${workerData}`;
  for (const end = performance.now() + FOR_MS; performance.now() < end; ) {
    Pipe.advertise({ id, width: 1, height: 1, channels: 1, pixelFormat: "Mono8", dtype: "U8", stride: 1, bytesPerFrame: 1, ringDepth: 0 });
    Pipe.drop(id);
  }
} else if (process.argv[2] === "report") {
  installCrashHandler(); // a crash prints its backtrace
  let running = THREADS, reports = 0, seen = 0;
  for (let i = 0; i < THREADS; i++) new Worker(fileURLToPath(import.meta.url), { workerData: i }).on("exit", () => { running--; });
  while (running) {
    for (let i = 0; i < 100; i++, reports++) seen += Graph.report().filter(({ id }) => id.startsWith("dropped/")).length;
    await new Promise((next) => setImmediate(next));
  }
  assert(seen > 0, "no report met a pipe");
  console.log(`132-report-while-dropping: ${reports} reports, ${seen} rows OK.`);
  process.exit(0);
} else {
  const [code, signal] = await new Promise<[number | null, string | null]>((done) => fork(fileURLToPath(import.meta.url), ["report"]).on("exit", (...end) => done(end)));
  assert(code === 0, `reporting: ended with ${signal ?? code}`);
}
