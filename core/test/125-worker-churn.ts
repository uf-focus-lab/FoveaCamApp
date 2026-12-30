// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Workers load the addon while others end, again and again: none waits for another for good.
// In two of the lanes they end in the middle of a recorded graph, one of them on the fake camera.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker, isMainThread, workerData } from "node:worker_threads";

const LANES = 6, WORKERS = 40, WITHIN_MS = 90_000;
type Busy = { dir: string; id: string; camera: boolean };

async function record({ dir, id, camera }: Busy): Promise<void> {
  const { Aravis, Pipe, Recorder } = await import("core");
  const { advertise, attachBrick, brickStats, createSource } = await import("./support/bricks.ts");
  const { recording } = await import("./support/recording.ts");
  const { waitUntil } = await import("./support/sim.ts");
  const width = 64, height = 48, channels = 4, pipe = `${id}/pipe`;
  const spec = { id: pipe, width, height, channels, pixelFormat: "RGBA8", dtype: "U8", stride: width * channels, bytesPerFrame: width * height * channels, ringDepth: 4 } as const;
  if (camera) {
    const [device] = await Aravis.Camera.list();
    const [h, w] = (await device!.grab(2_000_000)).raw.shape as [number, number];
    advertise({ ...spec, width: w, height: h, stride: w * channels, bytesPerFrame: w * h * channels });
    attachBrick("convert", pipe, { camera: device! });
  } else {
    createSource(id, Object.assign(new Uint8Array(width * height * channels), { shape: [height, width], channels }) as never, 200, true);
    advertise(spec);
    attachBrick("fovea", pipe, { inputs: [id], params: { rect: { x: 0, y: 0, width, height } } });
  }
  Pipe.connect(pipe, 0);
  Recorder.addStream(recording(`${id}/recorder`, join(dir, `${id.replaceAll("/", "-")}.fcap`)), "frames", pipe, {}, false);
  await waitUntil(() => (brickStats(pipe)?.dispatch?.tap.count ?? 0) > 2, 5000, "recorded frames");
}

if (!isMainThread) {
  await import("core");
  if (workerData) {
    await record(workerData as Busy);
    process.exit(0);
  }
} else if (process.argv[2] === "churn") {
  const { Testing, installCrashHandler } = await import("core");
  installCrashHandler(); // a crash prints its backtrace
  Testing.enableFakeCamera();
  const dir = mkdtempSync(join(tmpdir(), "worker-churn-"));
  await Promise.all(Array.from({ length: LANES }, async (_, lane) => {
    for (let i = 0; i < WORKERS; i++) {
      const busy: Busy | null = lane < 2 ? { dir, id: `churn/${lane}/${i}`, camera: lane === 0 } : null;
      const code = await new Promise((ended, failed) => new Worker(fileURLToPath(import.meta.url), { workerData: busy }).on("exit", ended).on("error", failed));
      assert.equal(code, 0, `worker ${i} of lane ${lane}`);
    }
  }));
  rmSync(dir, { recursive: true, force: true });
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
