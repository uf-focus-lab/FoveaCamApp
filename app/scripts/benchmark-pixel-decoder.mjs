// From the workspace root:
// node app/scripts/benchmark-pixel-decoder.mjs
// node app/scripts/benchmark-pixel-decoder.mjs --workers [--steady-frames=660] [--jump-count=3] [--host-stall-ms=35] [--with-renderer] [--legacy-pump] [--variable-payload | --dense=256 | --annular | --ring-debug | --stereo-gray=/path/to/alternating-left-right.gray | --checker-rgb=/path/to/1440x1080.rgb]
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { createServer } from "vite";
import { linearPayloadFixture } from "../test/fixtures/chip-grid/linear-payload.ts";
import { stripDimensions, stripFixture } from "../test/fixtures/chip-grid/strip-capacity.ts";
import { synth } from "../test/fixtures/chip-grid/annular.ts";

const denseOption = process.argv.find(arg => arg.startsWith("--dense="));
const denseTraces = workerData?.denseTraces ?? Number(denseOption?.slice("--dense=".length) ?? 0);
const stereoPath = workerData?.stereoPath ?? process.argv.find(arg => arg.startsWith("--stereo-gray="))?.slice("--stereo-gray=".length);
const alternating = workerData?.alternating ?? process.argv.includes("--alternating");
const algorithm = process.argv.includes("--original") ? "original" : "adaptive";
const ringDebug = process.argv.includes("--ring-debug");
const annular = workerData?.annular ?? (process.argv.includes("--annular") || ringDebug);
const withRenderer = process.argv.includes("--with-renderer");
if (![0, 128, 256].includes(denseTraces) || (isMainThread && denseTraces && !process.argv.includes("--workers")))
  throw new Error("Expected --dense=128 or --dense=256 with --workers");
const { width, height } = denseTraces ? stripDimensions(denseTraces) : { width: 1440, height: 1080 };
function convertRaster(source, channels, attenuate = false) {
  const data = new Uint8Array(source.length * channels);
  for (let i = 0; i < source.length; i++) {
    const v = attenuate ? Math.round(5 + source[i] * .93) : source[i];
    if (channels === 1) data[i] = v;
    else {
      data[i * 4] = v;
      data[i * 4 + 1] = v >> 1;
      data[i * 4 + 2] = v >> 2;
      data[i * 4 + 3] = 255;
    }
  }
  return { width, height, channels, data };
}

function load(name, channels, attenuate = false) {
  const source = gunzipSync(readFileSync(new URL(`../test/fixtures/chip-grid/${name}.gray.gz`, import.meta.url)));
  return convertRaster(source, channels, attenuate);
}


const summarize = times => {
  const ordered = [...times].sort((a, b) => a - b);
  const percentile = p => ordered.length ? +ordered[Math.ceil(p * ordered.length) - 1].toFixed(2) : null;
  return { p50: percentile(.5), p95: percentile(.95), p99: percentile(.99), max: percentile(1) };
};

function timedDecode(reader, image) {
  const start = performance.now();
  const result = reader.read(image);
  if (!result.aligned) throw new Error("archived optical lattice was not recovered");
  return [performance.now() - start, result];
}

async function benchDirect() {
  const server = await createServer({
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true, entries: [] },
    resolve: { alias: { "@lib": fileURLToPath(new URL("../lib", import.meta.url)) } },
  });
  try {
    const { createLinearGridReader } = await server.ssrLoadModule(fileURLToPath(new URL("../orchestrator/chip-grid-reader.ts", import.meta.url)));
    for (const channels of [1, 4]) {
      const names = ["154425-left", "154425-right"];
      const baseline = names.map(name => load(name, channels));
      const changedExposure = names.map(name => load(name, channels, true));
      const moved = ["2359-left", "2359-right"].map(name => load(name, channels));
      const readers = names.map(() => createLinearGridReader());
      const cold = readers.map((reader, eye) => timedDecode(reader, baseline[eye])[0]);
      const warm = names.map(() => []);
      const dualSerial = [];
      for (let tick = -12; tick < 120; tick++) {
        const pair = tick % 2 === 0 ? baseline : changedExposure;
        const start = performance.now();
        const durations = readers.map((reader, eye) => timedDecode(reader, pair[eye])[0]);
        if (tick < 0) continue;
        dualSerial.push(performance.now() - start);
        for (let eye = 0; eye < warm.length; eye++) warm[eye].push(durations[eye]);
      }
      const jumps = names.map(() => []);
      const recovered = names.map(() => []);
      for (let i = 0; i < 8; i++) {
        const pair = i % 2 === 0 ? moved : baseline;
        const from = i % 2 === 0 ? baseline : moved;
        for (let eye = 0; eye < readers.length; eye++) {
          const [, previous] = timedDecode(readers[eye], from[eye]);
          const [elapsed, next] = timedDecode(readers[eye], pair[eye]);
          if (previous.traceRows[0].path === next.traceRows[0].path) throw new Error("layout jump retained old geometry");
          jumps[eye].push(elapsed);
          recovered[eye].push(timedDecode(readers[eye], pair[eye])[0]);
        }
      }
      console.log(JSON.stringify({
        width, height, channels, framesPerEye: 120,
        coldMs: cold.map(v => +v.toFixed(2)),
        steadyMs: warm.map(summarize),
        dualSerialMs: summarize(dualSerial),
        jumpMs: jumps.map(summarize),
        firstFrameAfterJumpMs: recovered.map(summarize),
        dualSerialOver16_67Ms: dualSerial.filter(ms => ms > 1000 / 60).length,
      }));
    }
  } finally {
    await server.close();
  }

}

const eyes = ["L", "R"];
const steadyOption = process.argv.find(arg => arg.startsWith("--steady-frames="));
const steadyFrames = workerData?.steadyFrames ?? Number(steadyOption?.slice("--steady-frames=".length) ?? 180);
if (!Number.isSafeInteger(steadyFrames) || steadyFrames < 1) throw new Error("Expected a positive steady frame count");
const warmupFrames = stereoPath ? 120 : 45;
const jumpOption = process.argv.find(arg => arg.startsWith("--jump-count="));
const jumpCount = workerData?.jumpCount ?? Number(jumpOption?.slice("--jump-count=".length) ?? 1);
if (!Number.isSafeInteger(jumpCount) || jumpCount < 1) throw new Error("Expected a positive layout jump count");
const blankOption = process.argv.find(arg => arg.startsWith("--blank-frames="));
const blankFrames = workerData?.blankFrames ?? Number(blankOption?.slice("--blank-frames=".length) ?? 0);
if (!Number.isSafeInteger(blankFrames) || blankFrames < 0 || blankFrames > 45)
  throw new Error("Expected between zero and 45 blank frames before each layout jump");
const framesPerJump = 90;
const jumpFrames = stereoPath ? 0 : framesPerJump * jumpCount;
const periodMs = 1000 / 60;
const firstSteady = 2 + warmupFrames;
const firstJump = firstSteady + steadyFrames;
const lastSequence = firstJump + jumpFrames - 1;
const jumpIndex = seq => Math.floor((seq - firstJump) / framesPerJump);
const hostStallOption = process.argv.find(arg => arg.startsWith("--host-stall-ms="));
const hostStallMs = Number(hostStallOption?.slice("--host-stall-ms=".length) ?? 0);
if (!Number.isFinite(hostStallMs) || hostStallMs < 0 || hostStallMs > 200)
  throw new Error("Expected a host stall duration between 0 and 200 ms");

function checkerFrames(path) {
  const data = readFileSync(path);
  if (data.length !== width * height * 3) throw new Error("Checker fixture must be a 1440 × 1080 RGB raster");
  const normal = new Uint8Array(width * height * 4);
  const dimmed = new Uint8Array(normal.length);
  const moved = new Uint8Array(normal.length);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const dest = (y * width + x) * 4, src = (y * width + x) * 3;
      const movedX = Math.round((x - width / 2 - 23) / .8 + width / 2);
      const movedSource = (y * width + movedX) * 3;
      for (let c = 0; c < 3; c++) {
        normal[dest + c] = data[src + c];
        dimmed[dest + c] = Math.round(5 + data[src + c] * .93);
        if (movedX >= 0 && movedX < width) moved[dest + c] = data[movedSource + c];
      }
      normal[dest + 3] = dimmed[dest + 3] = moved[dest + 3] = 255;
    }
  }
  return {
    normal: eyes.map(() => [{ data: normal }, { data: dimmed }]),
    moved: eyes.map(() => ({ data: moved })),
  };
}

function changingPayloadFrames() {
  const frame = (seed, shift = 0) => convertRaster(linearPayloadFixture(seed, shift).image.data, 4);
  return {
    normal: eyes.map((_, eye) => Array.from({ length: 16 }, (_, i) => frame(0x12345678 + (i + eye * 16) * 997))),
    moved: eyes.map((_, eye) => frame(0x42abcdef + eye * 997, 15)),
  };
}

function denseFrames() {
  const { image } = stripFixture(denseTraces);
  const normal = [convertRaster(image.data, 4), convertRaster(image.data, 4, true)];
  const shifted = convertRaster(stripFixture(denseTraces, 5).image.data, 4);
  return { normal: eyes.map(() => normal), moved: eyes.map(() => shifted) };
}

function annularFrames() {
  const build = (text, seed) => synth(text, { width, height, seed, r: 320 });
  return {
    normal: eyes.map((_, eye) => [build("Hello", eye), build("Hello", 2 + eye)]),
    moved: eyes.map((_, eye) => build("World", 4 + eye)),
  };
}

// For un-subtracted, inverted-first exposures pass --alternating with --stereo-gray.
// Interleaved mono frames, L0 R0 L1 R1 ... . Expand once before timing so
// the normal four-channel SHM producer and ingress run at full bandwidth.
function stereoFrames(path) {
  const pixels = readFileSync(path), size = width * height;
  if (pixels.length < 4*size || pixels.length % (2*size)) throw new Error("Expected complete stereo pairs");
  if (alternating && pixels.length % (4*size)) throw new Error("Alternating replay needs complete exposure pairs");
  const normal = eyes.map((_, eye) => Array.from({ length: pixels.length/(2*size) }, (_, i) => {
    const start = (i*2 + eye)*size;
    return convertRaster(pixels.subarray(start, start+size), 4);
  }));
  return { normal, moved: normal.map(frames => frames[frames.length-1]) };
}

async function produce() {
  const { Shm } = await import("core");
  const topics = eyes.map(side => Shm.topicKey(`pixel-benchmark:${process.pid}:${Date.now()}:${side}`));
  const writers = topics.map(topic => new Shm.Writer(topic));
  const { normal, moved } = stereoPath ? stereoFrames(stereoPath) : annular ? annularFrames() : denseTraces ? denseFrames() : workerData.checkerPath ? checkerFrames(workerData.checkerPath) : workerData.variablePayload ? changingPayloadFrames() : {
    normal: ["154425-left", "154425-right"].map(name => [load(name, 4), load(name, 4, true)]),
    moved: ["2359-left", "2359-right"].map(name => load(name, 4)),
  };
  const blank = blankFrames ? { data: new Uint8Array(width * height * 4) } : null;
  // Replay the device clock independently of host scheduling jitter. Use
  // actual publication times for host latency in this mode.
  const publish = (writer, image, exposure = 0) => {
    const start = process.hrtime.bigint();
    writer.nextSlot([height, width], 4).write(image.data);
    const deviceTimestamp = alternating ? BigInt(exposure+1)*16666667n : start;
    const frame = writer.publish({ deviceTimestamp }).shm;
    return { ...frame, at: process.hrtime.bigint() };
  };
  const startSignal = Promise.withResolvers(), stopSignal = Promise.withResolvers();
  let active = true;
  parentPort.on("message", message => {
    if (message === "start") startSignal.resolve();
    if (message === "stop") {
      active = false;
      startSignal.resolve();
      stopSignal.resolve();
    }
  });
  try {
    const seeds = writers.map((writer, eye) => publish(writer, normal[eye][0]));
    const publicationTimes = seeds.map(seed => [undefined, seed.at]);
    const names = seeds.map(seed => seed.seg);
    parentPort.postMessage({ kind: "ready", names });
    await startSignal.promise;

    const intervals = [], jumpAt = Array.from({ length: jumpCount }, () => []);
    const start = performance.now();
    let previous = start;
    for (let i = 0; active && i < warmupFrames + steadyFrames + jumpFrames; i++) {
      const next = start + i * periodMs;
      while (performance.now() + .15 < next) await delay(Math.max(1, next - performance.now()));
      const now = performance.now();
      if (i >= warmupFrames && i < warmupFrames + steadyFrames) intervals.push(now - previous);
      previous = now;
      const seq = i + 2;
      const jump = jumpIndex(seq);
      for (let eye = 0; eye < writers.length; eye++) {
        const afterJump = jump >= 0 && jump % 2 === 0;
        const duringBlank = blank && jump >= 0 && (seq - firstJump) % framesPerJump < blankFrames;
        const frame = duringBlank ? blank : afterJump && !stereoPath ? moved[eye]
          : normal[eye][(i + Number(alternating)) % normal[eye].length];
        if (jump >= 0 && (seq - firstJump) % framesPerJump === 0) jumpAt[jump].push(process.hrtime.bigint());
        publicationTimes[eye].push(publish(writers[eye], frame, i+1).at);
      }
    }
    parentPort.postMessage({ kind: "done", intervals: summarize(intervals), jumpAt, publicationTimes });
    await stopSignal.promise;
  } finally {
    for (const writer of writers) writer.close();
    parentPort.close();
  }
}

async function benchWorkers(checkerPath, variablePayload) {
  if ([checkerPath, variablePayload, denseTraces, annular, stereoPath].filter(Boolean).length > 1)
    throw new Error("Choose one replay input");
  if (stereoPath && (blankFrames || jumpOption))
    throw new Error("Stereo replay follows recorded frames directly. Omit --blank-frames and --jump-count.");
  if (checkerPath && withRenderer) throw new Error("--with-renderer currently replays Pixels publication");
  if (alternating && (!stereoPath || algorithm !== "adaptive")) throw new Error("--alternating requires --stereo-gray and Adaptive");
  const { build } = await import("esbuild");
  const app = fileURLToPath(new URL("../", import.meta.url));
  const artifacts = mkdtempSync(join(process.env.FOVEACAM_TEST_OUTPUT ?? app, ".pixel-benchmark-"));
  const workerEntry = join(app, "orchestrator/vision-worker.ts");
  const legacyPump = process.argv.includes("--legacy-pump");
  const decoders = [];
  let producer;
  let renderer;
  try {
    await build({
      entryPoints: {
        "vision-worker": workerEntry,
        "vision-worker-host": join(app, "orchestrator/vision-worker-host.ts"),
        ...(withRenderer && { "benchmark-decoder-session": join(app, "scripts/benchmark-decoder-session.ts") }),
      },
      bundle: true, platform: "node", format: "esm", outdir: artifacts, outExtension: { ".js": ".mjs" },
      external: ["core", "core/*", "electron"],
      alias: { "@lib": join(app, "lib"), "@modules": join(app, "modules") },
      logLevel: "warning",
      // Compare the original latest-frame pump with the exact same decoder,
      // fixtures and host. This switch exists only in the benchmark bundle.
      plugins: legacyPump ? [{
        name: "benchmark-latest-frame-pump",
        setup(build) {
          build.onLoad({ filter: /vision-worker\.ts$/ }, ({ path }) => {
            if (path !== workerEntry) return;
            const original = readFileSync(path, "utf8");
            const condition = 'if (kind === "ring" && input && pixelLeaseCapacity(Math.floor(input.bytesPerFrame / input.channels)))';
            if (!original.includes(condition)) throw new Error("Pixels pipeline entry changed");
            return { contents: original.replace(condition, "if (false)"), loader: "ts", resolveDir: join(app, "orchestrator") };
          });
        },
      }] : [],
    });
    const { createVisionWorker, readerAddonPath } = await import(pathToFileURL(join(artifacts, "vision-worker-host.mjs")));
    if (withRenderer) {
      const { attachReplayRenderer } = await import(pathToFileURL(join(artifacts, "benchmark-decoder-session.mjs")));
      renderer = attachReplayRenderer({ firstSteady, firstJump, lastSequence });
      // Any transport error is also surfaced when the summary is awaited.
      renderer.summary.catch(() => {});
    }
    const samples = eyes.map(() => []);
    const firstFrameSeen = eyes.map(() => Promise.withResolvers());
    const finalFrameSeen = eyes.map(() => Promise.withResolvers());
    const workerStats = eyes.map(() => []);
    const stalls = [];
    const stallBuffer = hostStallMs ? new Int32Array(new SharedArrayBuffer(4)) : undefined;
    let nextStallSequence = firstSteady + 15;
    let lastStalledJump = -1;
    producer = new Worker(new URL(import.meta.url), { workerData: { alternating, stereoPath, checkerPath, variablePayload, steadyFrames, denseTraces, annular, jumpCount, blankFrames } });
    const [started, finished] = [Promise.withResolvers(), Promise.withResolvers()];
    const failed = Promise.withResolvers();
    producer.on("error", error => failed.reject(error));
    producer.on("message", message => {
      if (message.kind === "ready") started.resolve(message);
      if (message.kind === "done") finished.resolve(message);
    });
    const { names } = await Promise.race([started.promise, failed.promise]);
    const readerPath = readerAddonPath();
    for (const [index, role] of eyes.entries()) {
      const params = checkerPath
        ? { kind: "mirror-checker", enabled: true, roles: { [role]: { contextId: `benchmark/${role}`, selectedCell: { row: 8, column: 9 } } } }
        : { kind: "ring", enabled: true,
          roles: { [role]: { enabled: true, algorithm, scanMode: annular ? "ring" : alternating ? "sawtooth" : "triangle",
            alternating, alternatingPeriodNs: alternating ? 16666667 : undefined, debug: ringDebug, packetPlugin: annular ? "mirror-link" : undefined } } };
      const worker = new Worker(join(artifacts, "vision-worker.mjs"));
      worker.on("error", error => firstFrameSeen[index].reject(error));
      worker.on("message", message => {
        if (message.kind === "stats") workerStats[index].push(message.workload);
      });
      const decoder = createVisionWorker({
        pipes: [{ role, shmName: names[index], width, height, channels: 4, bytesPerFrame: width * height * 4 }],
        params,
        meterName: `benchmark/pixels/${role}`,
      }, ({ values, frames }) => {
        const arrived = process.hrtime.bigint();
        const value = values[role];
        const { source } = value;
        const seq = Number(source.seqExact);
        renderer?.publish(role, value);
        const jump = jumpIndex(seq);
        const valid = checkerPath ? value.ok : annular
          ? value.ok && value.text === (jump >= 0 && jump % 2 === 0 ? "World" : "Hello") && (!ringDebug || frames.length === 1)
          : value.grid.aligned === true;
        samples[index].push({
          seq,
          arrived,
          latency: Number(arrived - BigInt(source.deviceTimestampExact)) / 1e6,
          valid,
          adaptive: !!value.grid?.traceRows?.[0]?.sampling?.sweepStep,
          layoutId: !valid ? undefined : checkerPath ? source.layoutId : annular ? value.text :
            `${value.grid.rows.length}/${value.grid.geometry.boundaries[0].toFixed(2)}`,
        });
        if (seq === 1) {
          if (valid || stereoPath) firstFrameSeen[index].resolve();
          else firstFrameSeen[index].reject(new Error(`${role} initial fixture did not decode: ${value.reason ?? value.grid?.reason ?? value.text ?? "unknown"}`));
        }
        if (seq === lastSequence) finalFrameSeen[index].resolve();
        const stallSteady = seq >= nextStallSequence && seq < firstJump;
        const stallJump = jumpCount > 1 && jump >= 0 && jump > lastStalledJump;
        if (stallBuffer && role === "L" && (stallSteady || stallJump)) {
          const start = performance.now();
          // Hold the orchestrator-equivalent loop, including its result ACK,
          // while the independent producer and decoder workers keep running.
          Atomics.wait(stallBuffer, 0, 0, hostStallMs);
          stalls.push({ seq, ms: +(performance.now() - start).toFixed(2) });
          if (stallSteady) nextStallSequence += 60;
          else lastStalledJump = jump;
        }
      }, { readerPath, spawn: () => worker });
      decoders.push(decoder);
    }
    const bound = (promise, label, ms) => {
      const timeout = AbortSignal.timeout(Math.ceil(ms));
      return Promise.race([promise, new Promise((_, reject) => timeout.addEventListener("abort", () => reject(new Error(label)), { once: true }))]);
    };
    await bound(Promise.all(firstFrameSeen.map(x => x.promise)), "first worker result timed out", 10000);
    producer.postMessage("start");
    const { intervals, jumpAt, publicationTimes } = await bound(Promise.race([finished.promise, failed.promise]), "60 Hz producer timed out", 5000 + 2 * periodMs * (warmupFrames + steadyFrames + jumpFrames));
    await bound(Promise.all(finalFrameSeen.map(x => x.promise)), "final worker results timed out", 3000);
    const rendererSummary = renderer && await bound(renderer.summary, "final renderer patch timed out", 3000);
    const results = samples.map((records, eye) => {
      if (alternating) for (const r of records) r.latency = Number(r.arrived - publicationTimes[eye][r.seq])/1e6;
      if (records.some((record, i) => i > 0 && record.seq <= records[i - 1].seq))
        throw new Error(`${eyes[eye]} results arrived out of sequence`);
      const missingRanges = records.slice(1).flatMap((record, i) => {
        const previous = records[i].seq;
        if (record.seq === previous + 1) return [];
        const times = publicationTimes[eye].slice(Math.max(1, previous - 2), Math.min(record.seq + 3, lastSequence + 1));
        const publishedMs = times.slice(1).map((time, j) => +(Number(time - times[j]) / 1e6).toFixed(2));
        return [{ first: previous + 1, last: record.seq - 1, nearbyPublicationIntervalsMs: publishedMs }];
      });
      const warmup = records.filter(record => record.seq > 1 && record.seq < firstSteady);
      const steady = records.filter(r => r.seq >= firstSteady && r.seq < firstJump);
      const jump = records.filter(r => r.seq >= firstJump);
      const aligned = steady.filter(r => r.valid);
      let layout = records[0].layoutId;
      const jumps = (stereoPath ? [] : jumpAt).map((publishAt, i) => {
        const window = jump.filter(record => jumpIndex(record.seq) === i);
        const expectedBlank = window.filter(record => (record.seq - firstJump) % framesPerJump < blankFrames);
        if (expectedBlank.some(record => record.valid)) throw new Error("Blank frame retained a previous layout");
        const firstAligned = window.find(record => record.valid);
        if (!firstAligned || firstAligned.layoutId === layout)
          throw new Error(`layout jump ${i + 1} failed to establish new geometry for ${eyes[eye]}`);
        layout = firstAligned.layoutId;
        const live = window.find(record => record.valid && record.latency <= 2 * periodMs);
        const elapsed = record => +(Number(record.arrived - publishAt[eye]) / 1e6).toFixed(2);
        return { firstResultMs: elapsed(window[0]), firstAlignedMs: elapsed(firstAligned),
          returnWithinTwoPeriodsMs: live ? elapsed(live) : null,
          skipped: framesPerJump - window.length, invalid: window.filter(r => !r.valid).length,
          ...(blankFrames && { expectedUnresolved: expectedBlank.length }) };
      });
      const stageWindows = workerStats[eye].flatMap(stats => stats.pixelStages ? [stats.pixelStages] : []);
      const stageMaxMs = Object.fromEntries(Object.keys(stageWindows[0] ?? {})
        .filter(name => typeof stageWindows[0][name] === "object")
        .map(name => [name, +(Math.max(...stageWindows.map(stage => stage[name].max))).toFixed(2)]));
      return {
        ...(alternating && { firstPairMs: +records[1].latency.toFixed(2) }),
        firstResultAfterWorkerStartMs: +records[0].latency.toFixed(2),
        skippedWarmup: warmupFrames - warmup.length,
        invalidWarmup: warmup.filter(record => !record.valid).length,
        decodedSteady: aligned.length,
        invalidSteady: steady.length - aligned.length,
        skippedSteady: steadyFrames - steady.length,
        steadyLayoutCount: new Set(aligned.map(result => result.layoutId)).size,
        steadyCaptureToHostMs: summarize(steady.map(r => r.latency)),
        steadyResultIntervalMs: summarize(steady.slice(1).map((r, i) => Number(r.arrived - steady[i].arrived) / 1e6)),
        ...(stereoPath && {
          steadyInputHz: +(1000*(steadyFrames-1)/(Number(publicationTimes[eye][lastSequence]-publicationTimes[eye][firstSteady])/1e6)).toFixed(2),
          deliveryHz: +(1000*(steady.length-1)/(Number(steady.at(-1).arrived-steady[0].arrived)/1e6)).toFixed(2),
          firstHalfLatencyMs: summarize(steady.slice(0,steady.length>>1).map(r=>r.latency)),
          secondHalfLatencyMs: summarize(steady.slice(steady.length>>1).map(r=>r.latency)),
          delivered: records.length, expected: lastSequence,
          adaptiveSteady: steady.filter(r => r.adaptive).length,
          lastLatencyMs: +records.at(-1).latency.toFixed(2),
          lateSteady: steady.filter(r => r.latency > periodMs).length,
        }),
        layoutJumpToFirstResultMs: jumps[0]?.firstResultMs,
        layoutJumpToFirstAlignedMs: jumps[0]?.firstAlignedMs,
        invalidJumpWindow: jump.filter(r => !r.valid).length,
        skippedJumpWindow: jumpFrames - jump.length,
        workerReportedDropMax: Math.max(0, ...workerStats[eye].map(stats => stats.drops.total)),
        jumps,
        ...(missingRanges.length && { missingRanges }),
        ...(stageWindows.length && {
          stageMaxMs,
          maxLeases: Math.max(...workerStats[eye].map(stats => stats.pixelIngress?.highWater ?? 0)),
          leaseCapacity: workerStats[eye].find(stats => stats.pixelIngress)?.pixelIngress.capacity,
        }),
      };
    });
    console.log(JSON.stringify({
      decoder: checkerPath ? "checker" : "pixels",
      algorithm,
      input: stereoPath ? "stereo mono replay" : annular ? "synthetic noisy ellipse" : denseTraces ? `synthetic ${denseTraces}-trace strip` :
        variablePayload ? "synthetic changing payloads" : "archived captures",
      ...(annular && { ringDebug }),
      ...(stereoPath && { warmupFrames, alternating }),
      width, height, channels: 4, targetHzPerEye: 60, producedSteadyFramesPerEye: steadyFrames,
      pump: checkerPath || legacyPump ? "latest" : "ordered",
      ...(rendererSummary && { renderer: rendererSummary }),
      producedIntervalMs: intervals, hostStalls: stalls, L: results[0], R: results[1],
    }));
  } finally {
    for (const decoder of decoders) decoder.terminate();
    await renderer?.close();
    if (producer && producer.threadId !== -1) {
      const exited = once(producer, "exit").catch(() => undefined);
      producer.postMessage("stop");
      if (await Promise.race([exited.then(() => false), delay(300).then(() => true)])) await producer.terminate();
    }
    rmSync(artifacts, { recursive: true, force: true });
  }
}

if (!isMainThread) await produce();
else if (process.argv.includes("--workers")) {
  const checker = process.argv.find(arg => arg.startsWith("--checker-rgb="));
  await benchWorkers(checker?.slice("--checker-rgb=".length), process.argv.includes("--variable-payload"));
}
else await benchDirect();
