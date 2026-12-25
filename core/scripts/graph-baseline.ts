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
// Prints Markdown: per-producer dispatch cost (every consumer at full rate, then
// as the app connects them), 60 Hz recordings, the duration of each teardown step,
// and an activate/idle soak.

import { attachBrick, detachBrick, drop, advertise } from "../test/support/bricks.ts";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { cpus, loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import { Aravis, Pipe, Recorder, Testing, Graph, Tracker, cleanup, steadyNowNs } from "core";
import type { Description } from "core/Graph";
import type { ProbeSnapshot } from "core/Pipe";
import type { Mat } from "core/Vision";
import { recording } from "../test/support/recording.ts";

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
type Running = { stop(): Step[]; steer(patch: boolean, x: number): void };
const KCF = "camera/C/undistort/kcf";
const STRIP = "camera/C/undistort/slice/scope-strip", TILE = "camera/C/undistort/slice/scope-tile";

const frames = (format: string, width: number, height: number, channels: number, dtype = "U8") => {
  const bytes = dtype === "F32" ? 4 : dtype === "U16" ? 2 : 1;
  return { pixelFormat: format, dtype, width, height, channels, stride: width * channels * bytes, bytesPerFrame: width * height * channels * bytes };
};

/** Every pipe a consumer holds open in the app: views, match workers, capture. The
 *  views read at `viewHz`. Without `synthetic` the three pictures come from the fake
 *  camera, so no declared param is larger than in the app. With a
 *  `viewHz`, raw and zlib are held as a recorder holds them. */
function activate(viewHz = Infinity, synthetic = true): Running {
  const rgba = frames("RGBA8", W, H, 4);
  const expose = { ringDepth: 4 };
  const strip = { x: 0, y: 360, width: W, height: 360 }, tile = { x: 480, y: 360, width: 480, height: 360 };
  const raw = frames("Mono8", camW, camH, rawChannels, rawBytes > 1 ? "U16" : "U8");
  const source = (fps: number) => synthetic
    ? { kind: "test-source", params: { image, fps, hostClock: true } }
    : { kind: "convert", inputs: ["camera/fake"], output: frames("RGBA8", camW, camH, 4) };
  const nodes = {
    "camera/C/convert": source(WIDE_FPS),
    "camera/L/convert": source(FOVEA_FPS),
    "camera/R/convert": source(FOVEA_FPS),
    "camera/C/undistort": { kind: "undistort", inputs: ["camera/C/convert"], params: { cal: calibration }, output: rgba },
    [KCF]: { kind: "hybrid", inputs: ["camera/C/undistort"], params: {} },
    "camera/L/undistort": { kind: "undistort", inputs: ["camera/L/convert"], params: { homography: true }, output: rgba, expose },
    "camera/R/undistort": { kind: "undistort", inputs: ["camera/R/convert"], params: { homography: true }, output: rgba, expose },
    [STRIP]: { kind: "fovea", inputs: ["camera/C/undistort"], params: { rect: strip }, output: rgba },
    [TILE]: { kind: "fovea", inputs: ["camera/C/undistort"], params: { rect: tile }, output: rgba, expose },
    "camera/C/undistort/slice/scope-strip/scale/match": { kind: "scale", inputs: ["camera/C/undistort/slice/scope-strip"], params: { ratio: 0.5 }, output: rgba, expose },
    "camera/L/convert/scale/scope-needle": { kind: "scale", inputs: ["camera/L/convert"], params: { dsize: { width: 240, height: 180 } }, output: frames("RGBA8", 240, 180, 4), expose },
    "camera/R/convert/scale/scope-needle": { kind: "scale", inputs: ["camera/R/convert"], params: { dsize: { width: 240, height: 180 } }, output: frames("RGBA8", 240, 180, 4), expose },
    "stereo/scope": { kind: "stereo", inputs: ["camera/L/undistort", "camera/R/undistort"], params: { minDisparity: -256, numDisparities: 512 }, output: frames("Disparity32F", W, H, 1, "F32") },
    "stereo/scope/heatmap/view": { kind: "heatmap", inputs: ["stereo/scope"], params: { min: -256, max: 255 }, output: rgba, expose },
    "camera/fake": { kind: "camera", params: { device: camera } },
    "camera/fake/convert": { kind: "convert", inputs: ["camera/fake"], output: frames("RGBA8", camW, camH, 4), expose },
    "camera/fake/raw": { kind: "raw", inputs: ["camera/fake"], output: raw, expose },
    "camera/fake/raw/zlib": { kind: "compress", inputs: ["camera/fake/raw"], output: { ...raw, pixelFormat: "Mono8/zlib" }, expose },
  };
  const recorded = Number.isFinite(viewHz) ? 0 : Infinity;
  const holds = [
    ...["camera/L/undistort", "camera/R/undistort", "camera/C/undistort/slice/scope-tile", "stereo/scope/heatmap/view", "camera/fake/convert"]
      .map((pipe) => ({ pipe, maxHz: viewHz })),
    ...["camera/C/undistort/slice/scope-strip/scale/match", "camera/L/convert/scale/scope-needle", "camera/R/convert/scale/scope-needle"]
      .map((pipe) => ({ pipe, maxHz: Infinity })),
    ...["camera/fake/raw", "camera/fake/raw/zlib"].map((pipe) => ({ pipe, maxHz: recorded })),
  ];
  Graph.apply("baseline", { nodes, holds } as unknown as Description);
  const tilt = new Float64Array([1.01, 0.01, -6, -0.01, 0.99, 4, 1e-6, 0, 1]);
  for (const eye of ["L", "R"]) Aravis.pushHomography(`camera/${eye}/undistort`, steadyNowNs(), tilt);

  const tracker = Tracker.tracker(KCF);
  tracker.arm({ x: 640, y: 460, width: 160, height: 160 });
  const results = tracker[Symbol.asyncIterator]();
  void (async () => { while (!(await results.next()).done); })().catch(() => {});

  return {
    stop() {
      const start = performance.now();
      Graph.apply("baseline", {});
      return [{ name: "graph", ms: performance.now() - start }];
    },
    /** Moves the two crops, as one tracker result does. */
    steer(patch: boolean, x: number) {
      const crops = { [STRIP]: { rect: { ...strip, x } }, [TILE]: { rect: { ...tile, x } } };
      if (patch) for (const [id, params] of Object.entries(crops)) Graph.patch("baseline", id, params);
      else {
        for (const [id, params] of Object.entries(crops))
          Graph.apply("baseline", { nodes: { ...nodes, [id]: { ...nodes[id as typeof TILE], params } }, holds } as unknown as Description);
        Pipe.list();
      }
    },
  };
}

const producers = () => new Map<string, ProbeSnapshot>(
  Graph.report().flatMap((row) => (row.kind !== "pipe" && row.stats ? [[row.id, row.stats] as const] : [])),
);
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
      ((b.totalMs - a.totalMs) / frames).toFixed(2), ((b.taps - a.taps) / frames).toFixed(2), per("tap", "count").toFixed(2), per("tap", "ms").toFixed(2),
      per("ring", "count").toFixed(2), per("ring", "ms").toFixed(2), ((b.waitMs - a.waitMs) / frames).toFixed(2),
      (bytes / 1e6).toFixed(2), now.frameAge ? `${now.frameAge.meanMs.toFixed(1)} / ${now.frameAge.maxMs.toFixed(1)}` : "–"]];
  });
  table(["producer", "fps", "busy ms", "dispatch ms", "taps", "tap copies", "tap copy ms", "ring writes", "ring ms", "FIFO wait ms", "MB copied", "age ms (mean / 10 s max)"], rows);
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
/** What malloc has handed out and what it keeps of the freed large blocks, in MB;
 *  RSS counts both. */
const malloc = () => {
  try {
    const summary = execFileSync("/usr/bin/vmmap", ["--summary", String(process.pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    const mb = (text = "0K") => Number.parseFloat(text) * ({ K: 1e-3, M: 1, G: 1e3 }[text.at(-1)!] ?? 0);
    const field = (row: RegExp, i: number) => mb(summary.split("\n").find((line) => row.test(line))?.replace(row, "").trim().split(/\s+/)[i]);
    return `${field(/^DefaultMallocZone_\S+/, 5).toFixed(1)} / ${field(/^Malloc Large \(empty\)/i, 1).toFixed(0)}`;
  } catch {
    return "–";
  }
};
const resources = () => ({ threads: Testing.threadNames().length, files: openFiles(), shm: sharedMemory(),
  report: Graph.report().map((row) => row.id).sort().join(), rssMb: Math.round(process.memoryUsage().rss / 1e6), malloc: malloc() });

console.log(`Machine: ${cpus()[0]?.model}, ${cpus().length} cores, load ${loadavg().map((v) => v.toFixed(1)).join(" ")}; node ${process.version}; ${W}×${H} RGBA8, wide ${WIDE_FPS} fps, foveas ${FOVEA_FPS} fps, fake camera ${camW}×${camH}.\n`);

const idleReport = resources().report;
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

graph.stop();

const steered = activate(60, false);
console.log("### Loop time of one steer (both crops)\n");
table(["path", "µs"], [["Graph.patch", true] as const, ["Graph.apply + Pipe.list", false] as const].map(([name, patch]) => {
  const N = 2000, start = performance.now();
  for (let i = 0; i < N; i++) steered.steer(patch, i % 200);
  return [name, (((performance.now() - start) * 1000) / N).toFixed(1)];
}));
steered.stop();

const asConnected = activate(60);
await sleep(2000);
const before60 = producers();
await sleep(SECONDS * 1000);
console.log("### The same graph with views at 60 Hz and raw/zlib held tap-only\n");
dispatchTable(before60, producers());

console.log("### Teardown of one activate/idle cycle\n");
table(["step", "ms"], asConnected.stop().map(({ name, ms }) => [name, ms.toFixed(1)]));

// ---- 60 Hz recordings of sensor-like Mono8 (or packed 12-bit) frames ---------
async function record60(streams: number, bytesPerRow: number, zlib: boolean) {
  let state = 1;
  const random = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 2 ** 32;
  const pixels = Uint8Array.from({ length: bytesPerRow * H }, (_, i) => 90 + 40 * Math.sin(i * 0.004) + 6 * (random() + random() - 1));
  const frame = Object.assign(pixels, { shape: [H, bytesPerRow], channels: 1 }) as unknown as Mat;
  const spec = { width: W, height: H, channels: 1, dtype: "U8", stride: bytesPerRow, bytesPerFrame: pixels.length, ringDepth: 4,
    maxWidth: bytesPerRow, maxHeight: H };
  const dir = mkdtempSync(join(tmpdir(), "graph-baseline-"));
  const recorder = recording("recorder/baseline", join(dir, "run.fcap"));
  const raws = Array.from({ length: streams }, (_, i) => `camera/rec${i}/raw`);
  const recorded = raws.map((raw) => {
    advertise({ ...spec, id: raw, pixelFormat: "Mono8" });
    attachBrick("test-raw", raw, { params: { image: frame, fps: 60 } });
    const id = zlib ? `${raw}/zlib` : raw;
    if (zlib) {
      advertise({ ...spec, id, pixelFormat: "Mono8/zlib", maxBytes: pixels.length + (pixels.length >> 8) + 64 });
      attachBrick("compress", id, { inputs: [raw] });
    }
    Recorder.addStream(recorder, raw, id, {}, false);
    Pipe.connect(id, 0);
    return id;
  });
  await sleep(SECONDS * 1000);
  const stats = producers();
  await Recorder.finalize(recorder, SECONDS);
  const counters = Recorder.stats(recorder);
  Recorder.destroy(recorder);
  for (const id of new Set([...recorded, ...raws])) { detachBrick(id); drop(id); }
  rmSync(dir, { recursive: true, force: true });
  return raws.map((raw, i) => {
    const c = counters[raw]!, s = stats.get(recorded[i]!)!, source = stats.get(raw)!;
    return [`${zlib ? "zlib" : "raw"} × ${streams}, ${(pixels.length / 1e6).toFixed(2)} MB`, source.dispatch!.frames, c.ingested, c.written, c.dropped,
      `${c.droppedQueue} / ${c.droppedRing} / ${c.droppedUpstream}`, c.written + c.dropped === c.ingested ? "yes" : "NO",
      zlib ? (s.busyMs / Math.max(1, s.dispatch!.frames)).toFixed(1) : "–", s.queue?.highWater ?? "–",
      source.dispatch!.ring.count + s.dispatch!.ring.count, (c.bytes / 1e6 / SECONDS).toFixed(0)];
  });
}
console.log(`### Recordings at 60 Hz for ${SECONDS} s\n`);
table(["recording", "camera frames", "ingested", "written", "dropped", "writer / burst / compressor", "written + dropped = ingested", "compress ms", "queue high water", "ring writes", "MB/s written"], [
  ...await record60(3, W, false), ...await record60(1, W, true), ...await record60(3, W, true), ...await record60(1, W * 1.5, true),
]);

console.log(`### Soak: ${CYCLES} activate/idle cycles\n`);
const rows: (string | number)[][] = [];
const record = (cycle: number | string) => {
  const r = resources();
  rows.push([cycle, r.threads, r.files, r.shm, r.report === idleReport ? "idle" : `${r.report.split(",").length} rows`, r.rssMb, r.malloc]);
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
const settled = rows.filter(([cycle]) => typeof cycle === "number" && cycle > CYCLES / 3).map((row) => [row[0], row[5]] as [number, number]);
const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
const slope = (points: [number, number][]) => {
  const x = mean(points.map(([at]) => at)), y = mean(points.map(([, rss]) => rss));
  return points.reduce((sum, [at, rss]) => sum + (at - x) * (rss - y), 0) / points.reduce((sum, [at]) => sum + (at - x) ** 2, 0);
};
if (settled.length > 2) console.log(`RSS slope over the last two thirds: ${(slope(settled) * 100).toFixed(2)} MB per 100 cycles\n`);
table(["cycle", "threads", "open files", "SHM descriptors", "Graph.report()", "RSS MB", "malloc live / freed large MB"], rows);
table(["teardown step", "median ms", "max ms"], [...totals].map(([name, all]) => {
  const sorted = [...all].sort((x, y) => x - y);
  return [name, sorted[sorted.length >> 1]!.toFixed(1), sorted.at(-1)!.toFixed(1)];
}));
cleanup();
