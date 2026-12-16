// Render the inputs with a Python environment that has NumPy and MirrorLinkSim:
// PYTHONPATH=../MirrorLinkSim/src python app/scripts/render-virtual-mirror-link.py /tmp/mirror-link-virtual
// Run with the Node runtime used to build the core addon, with local SHM access:
// node app/scripts/verify-virtual-mirror-link.mjs /tmp/mirror-link-virtual
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { build } from "esbuild";
import { Shm } from "core";

const output = process.argv[2];
if (!output) throw new Error("Pass the directory rendered by render-virtual-mirror-link.py");
const app = fileURLToPath(new URL("../", import.meta.url));
const input = JSON.parse(await readFile(join(output, "frames.json"), "utf8"));
const artifacts = await mkdtemp(join(app, ".mirror-link-virtual-"));

async function replay(name, scene, createVisionWorker) {
  const { role, width, height, trajectory } = scene;
  const gray = await readFile(resolve(output, scene.file));
  assert.equal(gray.length, width * height);
  const channels = 4;
  const rgb = new Uint8Array(width * height * channels);
  for (let i = 0, p = 0; i < gray.length; i++, p += channels) {
    rgb[p] = rgb[p + 1] = rgb[p + 2] = gray[i];
    rgb[p + 3] = 255;
  }
  const writer = new Shm.Writer(Shm.topicKey(`mirror-link-virtual:${process.pid}:${artifacts}:${name}`));
  const result = Promise.withResolvers();
  const timeout = setTimeout(() => result.reject(new Error(`${name}: vision result timed out`)), 10_000);
  let worker, decoder;
  try {
    writer.nextSlot([height, width], channels).write(rgb);
    const deviceTimestamp = process.hrtime.bigint();
    const { shm } = writer.publish({ deviceTimestamp });
    const params = trajectory ? {
      kind: "mirror-checker", enabled: true,
      roles: { [role]: { enabled: true, contextId: name, trajectory } },
    } : {
      kind: "ring", enabled: true,
      roles: { [role]: { enabled: true, scanMode: scene.axis ? "sawtooth" : "ring", linearAxis: scene.axis, packetPlugin: scene.text != null ? "mirror-link" : undefined } },
    };
    worker = new Worker(join(artifacts, "vision-worker.mjs"));
    worker.once("error", result.reject);
    worker.once("exit", code => result.reject(new Error(`${name}: vision worker exited (${code})`)));
    worker.on("message", message => {
      if (message.kind === "error") result.reject(new Error(`${name}: ${message.message}`));
    });
    decoder = createVisionWorker({
      pipes: [{ role, shmName: shm.seg, width, height, channels, bytesPerFrame: rgb.length }],
      params,
    }, ({ values }) => result.resolve(values[role]), { spawn: () => worker });
    const readout = await result.promise;
    assert.equal(readout.source.seqExact, shm.seq.toString(), name);
    assert.equal(readout.source.deviceTimestampExact, deviceTimestamp.toString(), name);
    assert.equal(readout.source.width, width, name);
    assert.equal(readout.source.height, height, name);
    if (!trajectory || !readout.ok) return { readout };
    const cell = readout.cells[Math.floor(readout.cells.length / 2)];
    const { contextId, seqExact } = readout.source;
    const sample = await decoder.captureCheckerFrame(role, contextId, seqExact);
    assert(sample, "Checker capture must return the original decoder frame");
    assert.deepEqual(sample.readout.source, readout.source);
    const frozen = Buffer.from(sample.pixels.buffer, sample.pixels.byteOffset, sample.pixels.byteLength);
    assert(frozen.equals(Buffer.from(rgb.buffer)), "Checker inspection returned a different raster");
    const inspection = { role, source: sample.readout.source, cell, channels };
    return { readout, inspection };
  } finally {
    clearTimeout(timeout);
    decoder?.terminate();
    await worker?.terminate();
    writer.close();
  }
}

try {
  await build({
    entryPoints: ["vision-worker", "vision-worker-host"].map(name => join(app, "orchestrator", name + ".ts")),
    bundle: true, platform: "node", format: "esm", outdir: artifacts, outExtension: { ".js": ".mjs" },
    external: ["core", "core/*", "electron"],
    alias: { "@lib": join(app, "lib"), "@modules": join(app, "modules") },
    logLevel: "warning",
  });
  const { createVisionWorker } = await import(pathToFileURL(join(artifacts, "vision-worker-host.mjs")));
  const results = {};
  for (const [name, scene] of Object.entries(input.frames)) results[name] = await replay(name, scene, createVisionWorker);
  await writeFile(join(output, "readouts.json"), JSON.stringify({ ...input, results }) + "\n");

  const wide = results.wide.readout.grid, tall = results.tall.readout.grid;
  assert(wide.aligned && wide.rows.length < wide.rows[0].confidences.length, `wide matrix: ${wide.reason}`);
  assert(tall.aligned && tall.rows.length > tall.rows[0].confidences.length, `tall matrix: ${tall.reason}`);
  assert.equal(results.ring.readout.text, input.frames.ring.text, results.ring.readout.reason);
  const partial = results["partial-ring"].readout.grid;
  const ringSamples = partial?.geometry?.sampling?.positions.length;
  assert(partial?.rows.some(row => row.clipped && row.sourceRange?.[1] > ringSamples),
    "A clipped arc must keep one phase across the zero-angle seam");
  const checker = results.checker.readout;
  const { trajectory: { rows, columns }, centers } = input.frames.checker;
  assert.equal(checker.cells.length, rows * columns / 2, checker.reason);
  assert.equal(new Set(checker.cells.map(cell => (cell.row + cell.column) % 2)).size, 1);
  assert(centers.every(([x, y]) => checker.cells.some(cell =>
    Math.hypot(cell.center.x - x, cell.center.y - y) < 1)), "Checker centers diverged from the simulated spots");
  assert.equal(results.blank.readout.grid?.rows.length, 0);
  console.log(JSON.stringify({
    renderer: input.generator,
    seed: input.seed,
    matrix: {
      wide: [wide.rows.length, wide.rows[0].confidences.length],
      tall: [tall.rows.length, tall.rows[0].confidences.length],
    },
    ringText: results.ring.readout.text,
    partialRingClippedAcrossSeam: true,
    checkerCells: checker.cells.length,
    checkerInspectionFrameMatched: true,
    blankRows: 0,
  }));
} finally {
  await rm(artifacts, { recursive: true, force: true });
}
