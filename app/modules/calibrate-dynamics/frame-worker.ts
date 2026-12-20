// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// Mirror Dynamics frame worker (its own electron build entry, spawned by
// frame-workers.ts): the module's per-frame image work, off the
// orchestrator loop. Pixels arrive in shared memory and are read in place.
import { parentPort } from "node:worker_threads";
import { FrameWork, type WorkIn } from "./frame-work";

const work = new FrameWork();
parentPort!.on("message", (message: WorkIn) => {
  const out = work.handle(message);
  if (!out) return;
  parentPort!.postMessage(out, out.kind === "frame" && out.frame ? [out.frame.bytes.buffer as ArrayBuffer] : []);
});
