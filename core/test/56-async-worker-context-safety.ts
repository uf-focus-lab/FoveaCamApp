// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
// AsyncTask completion must tolerate worker termination before/during result
// conversion and Promise settlement. A regression aborts the entire process,
// so run the real native exercise in a child with a watchdog. No camera,
// controller, SHM, or orchestrator startup is involved.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const child = spawnSync(
  process.execPath,
  [fileURLToPath(new URL("./fixtures/async-worker-context-safety.cjs", import.meta.url))],
  { encoding: "utf8", timeout: 60_000, maxBuffer: 1024 * 1024, env: process.env },
);
assert.equal(child.error, undefined, `child watchdog/startup: ${child.error?.message}`);
assert.equal(child.signal, null, `native child crashed (${child.signal}):\n${child.stderr}`);
assert.equal(child.status, 0, `native child exited ${child.status}:\n${child.stderr}\n${child.stdout}`);
const report = JSON.parse(child.stdout.trim().split("\n").at(-1)!);
assert.equal(report.terminated, 16);
assert.equal(report.pendingTasks, 128);
assert.equal(report.liveChecks, 37);
assert.equal(report.rejections, 2);
assert.equal(report.interruptedCompletions, 2);
assert.equal(report.sentinelRejections, 2);
console.log(`56-async-worker-context-safety: ${JSON.stringify(report)}`);
