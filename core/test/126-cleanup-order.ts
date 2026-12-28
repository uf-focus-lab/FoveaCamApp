// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// An environment that ends puts the hardware to rest by itself, whether it calls `cleanup()` or
// its worker just ends: the mirrors are halted and disarmed before the controller's port closes,
// and none of its threads or taps is left.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { Aravis, Pipe, Testing, cleanup } from "core";
import { Device } from "core/Controller";
import * as Graph from "core/Graph";
import { open } from "core/Motion";
import { advertise, attachBrick, brickStats } from "./support/bricks.ts";
import { ScriptedController } from "./support/scripted-controller.ts";
import { sleep, waitUntil } from "./support/sim.ts";
import { Method, Prop } from "./support/wire.ts";

if (process.platform === "win32") console.log("126-cleanup-order: skipped (requires openpty)");
else if (!isMainThread) {
  const { path, how } = workerData as { path: string; how: "cleanup" | "exit" };
  const [camera] = await Aravis.Camera.list();
  const [height, width] = (await camera!.grab(2_000_000)).raw.shape as [number, number];
  const pipe = `order/${how}`, seen = `seen/${how}`;
  advertise({ id: pipe, width, height, channels: 4, pixelFormat: "RGBA8", dtype: "U8", stride: width * 4, bytesPerFrame: width * height * 4, ringDepth: 4 });
  attachBrick("convert", pipe, { camera: camera! });
  Pipe.connect(pipe);
  let results = 0;
  Graph.apply(seen, { nodes: { [seen]: { kind: "test-track", inputs: [], params: { hz: 100 } } } } as unknown as Graph.Description);
  Graph.tap(seen, () => { results++; });
  const device = new Device(path);
  await device.verifyVersion();
  await device.enable();
  const motion = open(device);
  await waitUntil(() => results > 3 && brickStats(pipe)!.outputs.converted!.count > 3 && motion.probe().statePackets > 0, 5000, "frames and motion");
  if (how === "exit") process.exit(0);
  cleanup();
  const before = results;
  await sleep(200);
  parentPort!.postMessage(results - before);
} else {
  Testing.enableFakeCamera();
  const ours = () => Testing.threadNames().filter((name) => !/^(node|MainThread|libuv|V8|Delayed|Signal|WorkerThread)/.test(name));
  for (const how of ["cleanup", "exit"] as const) {
    const controller = new ScriptedController();
    try {
      const worker = new Worker(fileURLToPath(import.meta.url), { workerData: { path: controller.path, how } });
      const late: number[] = [];
      worker.on("message", (n: number) => late.push(n));
      const code = await new Promise((ended, failed) => worker.on("exit", ended).on("error", failed));
      controller.poll();
      const sent = controller.inbox.filter((p) => p.method === Method.SET);
      assert.equal(code, 0, how);
      assert.equal(sent.filter((p) => p.prop === Prop.HALT).length, 2, `${how}: the opening halt and the last`);
      const [halt, disarm] = sent.slice(-2);
      assert.equal(halt!.prop, Prop.HALT, `${how}: halted last`);
      assert.deepEqual([disarm!.prop, disarm!.payload[0]], [Prop.ENABLE, 0], `${how}: then disarmed`);
      if (how === "cleanup") assert.deepEqual(late, [0], "a tap still answered");
      await waitUntil(() => !ours().length, 2000, "threads").catch(() => {});
      assert.deepEqual(ours(), [], `${how}: threads are left`);
    } finally {
      controller.close();
    }
  }
  console.log("126-cleanup-order: halted, disarmed and joined, by cleanup and by an ending worker OK.");
}
process.exitCode ??= 0;
