// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Data-plane baseline of a representative graph, without hardware: the shape
// Disparity Scope composes (three cameras, wide undistort with two crops and a
// tracker, warped foveas into stereo and heatmap), driven by synthetic RGBA8
// sources that stand in for the three converters, plus Aravis's fake camera for
// one real capture thread (convert + raw + compress).
//
//   nice -n 19 node core/scripts/graph-baseline.ts [seconds] [cycles]
//
// Prints Markdown: per-producer dispatch cost, the duration of each teardown
// step, and an activate/idle soak.

import { execFileSync } from "node:child_process";
import { cpus, loadavg } from "node:os";
import { readdirSync } from "node:fs";
import { Aravis, Pipe, Testing, Topology, Tracker, cleanup, steadyNowNs } from "core";
import type { BrickOptions } from "core/Aravis";
import type { ProbeSnapshot } from "core/Pipe";
import type { Mat } from "core/Vision";

const SECONDS = Number(process.argv[2] ?? 8);
const CYCLES = Number(process.argv[3] ?? 50);
const WIDE_FPS = 100, FOVEA_FPS = 50;
const W = 1440, H = 1080;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const mat = (values: number[], shape: number[]) => Object.assign(new Float64Array(values), { shape, channels: 1 });

const image = (() => {
  const data = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      const v = 128 + 60 * Math.sin(x * 0.021 + y * 0.013) + 50 * Math.sin(x * 0.17) * Math.cos(y * 0.11);
      data.set([v, v, v, 255], (y * W + x) * 4);
    }
  return Object.assign(data, { shape: [H, W], channels: 4 }) as unknown as Mat;
})();
const calibration = {
  sensor_size: { width: W, height: H },
  camera_matrix: mat([W * 0.8, 0, W / 2, 0, W * 0.8, H / 2, 0, 0, 1], [3, 3]),
  dist_coeffs: mat([-0.1, 0.01, 0, 0, 0], [1, 5]),
  rvecs: [],
  tvecs: [],
} as never;

Testing.enableFakeCamera();
const [camera] = await Aravis.Camera.list();
const probe = await camera!.grab(2_000_000);
const [camH, camW] = probe.raw.shape as [number, number];
const rawChannels = probe.raw.channels ?? 1, rawBytes = probe.raw.BYTES_PER_ELEMENT;
probe.release?.();

type Step = { name: string; ms: number };
type Graph = { stop(): Step[] };

/** Every pipe a consumer holds open in the app: views, match workers, capture. */
function activate(): Graph {
  const retirers: { step: string; run: () => void }[] = [];
  const advertise = (id: string, width: number, height: number, pixelFormat: string, channels: number, elementBytes = 1, dtype = "U8") =>
    Pipe.advertise({ id, width, height, channels, pixelFormat, dtype, stride: width * channels * elementBytes,
      bytesPerFrame: width * height * channels * elementBytes, ringDepth: 4 });
  const brick = <K extends keyof BrickOptions>(step: string, kind: K, id: string, options: BrickOptions[K],
    { width = W, height = H, format = "RGBA8", channels = 4, elementBytes = 1, dtype = "U8", viewed = true } = {}) => {
    advertise(id, width, height, format, channels, elementBytes, dtype);
    Aravis.attachBrick(kind, id, options);
    if (viewed) Pipe.connect(id);
    retirers.push({ step, run: () => { Aravis.detachBrick(id); Pipe.drop(id); } });
    return id;
  };
  const source = (id: string, fps: number) => {
    Testing.createSource(id, image, fps, true);
    retirers.push({ step: "sources", run: () => void Testing.releaseSource(id) });
    return id;
  };

  const convert = { C: source("camera/C/convert", WIDE_FPS), L: source("camera/L/convert", FOVEA_FPS), R: source("camera/R/convert", FOVEA_FPS) };
  const wide = brick("undistort", "undistort", "camera/C/undistort", { inputs: [convert.C], params: { cal: calibration } }, { viewed: false });
  const warped = (["L", "R"] as const).map((eye) =>
    brick("undistort", "undistort", `camera/${eye}/undistort`, { inputs: [convert[eye]], params: { homography: true } }));
  const tilt = new Float64Array([1.01, 0.01, -6, -0.01, 0.99, 4, 1e-6, 0, 1]);
  for (const id of warped) Aravis.pushHomography(id, steadyNowNs(), tilt);

  const stripRect = { x: 0, y: 360, width: W, height: 360 };
  const strip = brick("slices", "fovea", "camera/C/undistort/slice/scope-strip", { inputs: [wide], params: { rect: stripRect } }, { viewed: false });
  brick("slices", "fovea", "camera/C/undistort/slice/scope-tile", { inputs: [wide], params: { rect: { x: 480, y: 360, width: 480, height: 360 } } });

  brick("scales", "scale", "camera/C/undistort/slice/scope-strip/scale/match", { inputs: [strip], params: { ratio: 0.5 } }, { width: W, height: H });
  for (const eye of ["L", "R"] as const)
    brick("scales", "scale", `camera/${eye}/convert/scale/scope-needle`, { inputs: [convert[eye]], params: { dsize: { width: 240, height: 180 } } }, { width: 240, height: 180 });

  const stereo = brick("stereo", "stereo", "stereo/scope", { inputs: [warped[0]!, warped[1]!], params: { minDisparity: -256, numDisparities: 512 } },
    { format: "Disparity32F", channels: 1, elementBytes: 4, dtype: "F32", viewed: false });
  brick("stereo", "heatmap", "stereo/scope/heatmap/view", { inputs: [stereo], params: { min: -256, max: 255 } });

  const tracker = Tracker.createChainedHybridTracker(wide, "camera/C/undistort/kcf");
  tracker.arm({ x: 640, y: 460, width: 160, height: 160 });
  const results = tracker[Symbol.asyncIterator]();
  void (async () => { while (!(await results.next()).done); })().catch(() => {});
  retirers.push({ step: "tracker", run: () => tracker.release() });

  brick("camera", "convert", "camera/fake/convert", { camera: camera! }, { width: camW, height: camH });
  const rawFormat = { width: camW, height: camH, format: "Mono8", channels: rawChannels, elementBytes: rawBytes, dtype: rawBytes > 1 ? "U16" : "U8" };
  const raw = brick("camera", "raw", "camera/fake/raw", { camera: camera! }, rawFormat);
  brick("camera", "compress", "camera/fake/raw/zlib", { inputs: [raw] }, rawFormat);

  return {
    stop() {
      const steps = new Map<string, number>();
      for (const { step, run } of retirers.reverse()) {
        const start = performance.now();
        run();
        steps.set(step, (steps.get(step) ?? 0) + performance.now() - start);
      }
      return [...steps].map(([name, ms]) => ({ name, ms }));
    },
  };
}

const SOURCES = ["camera/C/convert", "camera/L/convert", "camera/R/convert"];
const producers = () => new Map<string, ProbeSnapshot>([
  ...SOURCES.map((id) => [id, Testing.sourceStats(id)!] as const),
  ...Topology.report().flatMap((row) => (row.kind !== "pipe" && row.stats ? [[row.id, row.stats] as const] : [])),
]);
const table = (head: string[], rows: (string | number)[][]) => {
  console.log(`| ${head.join(" | ")} |\n|${head.map((_, i) => (i ? "--:" : "---")).join("|")}|`);
  for (const row of rows) console.log(`| ${row.join(" | ")} |`);
  console.log();
};

function dispatchTable(before: Map<string, ProbeSnapshot>, after: Map<string, ProbeSnapshot>): void {
  let wasted = 0;
  const rows = [...after].flatMap(([id, now]) => {
    const was = before.get(id);
    if (!now.dispatch || !was?.dispatch) return [];
    const [a, b] = [was.dispatch, now.dispatch];
    const frames = b.frames - a.frames;
    if (!frames) return [];
    const seconds = (now.window.snapshotAt - was.window.snapshotAt) / 1000;
    const per = (kind: "tap" | "ring", field: "count" | "bytes" | "ms") => (b[kind][field] - a[kind][field]) / frames;
    const bytes = per("tap", "bytes") + per("ring", "bytes");
    wasted += (bytes * frames) / seconds;
    return [[`\`${id}\``, (frames / seconds).toFixed(1), ((now.busyMs - was.busyMs) / frames).toFixed(2),
      ((b.totalMs - a.totalMs) / frames).toFixed(2), per("tap", "count").toFixed(2), per("tap", "ms").toFixed(2),
      per("ring", "count").toFixed(2), per("ring", "ms").toFixed(2), ((b.waitMs - a.waitMs) / frames).toFixed(2),
      (bytes / 1e6).toFixed(2), now.frameAge ? `${now.frameAge.meanMs.toFixed(1)} / ${now.frameAge.maxMs.toFixed(1)}` : "–"]];
  });
  table(["producer", "fps", "busy ms", "dispatch ms", "taps", "tap copy ms", "ring writes", "ring ms", "FIFO wait ms", "MB copied", "age at ring ms (mean / 10 s max)"], rows);
  console.log(`Copied in total: ${(wasted / 1e9).toFixed(2)} GB/s\n`);
}

const threadCounts = () => {
  const counts = new Map<string, number>();
  for (const name of Testing.threadNames()) counts.set(name || "(unnamed)", (counts.get(name || "(unnamed)") ?? 0) + 1);
  return counts;
};
const openFiles = () => readdirSync("/dev/fd").length;
const sharedMemory = () => {
  try {
    return execFileSync("/usr/sbin/lsof", ["-p", String(process.pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
      .split("\n").filter((line) => /PSXSHM|\/dev\/shm/.test(line)).length;
  } catch {
    return -1;
  }
};
const resources = () => ({ threads: Testing.threadNames().length, files: openFiles(), shm: sharedMemory(),
  pipes: Pipe.list().length, rssMb: Math.round(process.memoryUsage().rss / 1e6) });

console.log(`Machine: ${cpus()[0]?.model}, ${cpus().length} cores, load ${loadavg().map((v) => v.toFixed(1)).join(" ")}; node ${process.version}; ${W}×${H} RGBA8, wide ${WIDE_FPS} fps, foveas ${FOVEA_FPS} fps, fake camera ${camW}×${camH}.\n`);

const graph = activate();
await sleep(2000);
const before = producers();
await sleep(SECONDS * 1000);
const after = producers();
console.log(`### Dispatch per producer (per frame, over ${SECONDS} s)\n`);
dispatchTable(before, after);
console.log("### Threads by name\n");
const running = threadCounts();
table(["thread", "count"], [...running].sort().map(([name, count]) => [`\`${name}\``, count]));
console.log(`Total: ${[...running.values()].reduce((sum, count) => sum + count, 0)}\n`);

console.log("### Teardown of one activate/idle cycle\n");
table(["step", "ms"], graph.stop().map(({ name, ms }) => [name, ms.toFixed(1)]));

console.log(`### Soak: ${CYCLES} activate/idle cycles\n`);
const rows: (string | number)[][] = [];
const record = (cycle: number | string) => {
  const r = resources();
  rows.push([cycle, r.threads, r.files, r.shm, r.pipes, r.rssMb]);
};
record("idle before");
const totals = new Map<string, number[]>();
for (let cycle = 1; cycle <= CYCLES; cycle++) {
  const g = activate();
  await sleep(300);
  if (cycle === 1) record("active");
  for (const { name, ms } of g.stop()) totals.set(name, [...(totals.get(name) ?? []), ms]);
  if (cycle === 1 || cycle % 10 === 0 || cycle === CYCLES) {
    await sleep(100);
    record(cycle);
  }
}
table(["cycle", "threads", "open files", "SHM descriptors", "pipes", "RSS MB"], rows);
table(["teardown step", "median ms", "max ms"], [...totals].map(([name, all]) => {
  const sorted = [...all].sort((x, y) => x - y);
  return [name, sorted[sorted.length >> 1]!.toFixed(1), sorted.at(-1)!.toFixed(1)];
}));
cleanup();
