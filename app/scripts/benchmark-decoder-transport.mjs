// Read-only transport comparison over the SAME archived decoder output.
// Run with a Node version that supports TypeScript type stripping.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { serialize } from "node:v8";
import { performance } from "node:perf_hooks";
import { gunzipSync } from "node:zlib";
import { packDecoderReadout, unpackDecoderReadout, packDecoderEyes, mergeDecoderEyes } from "../lib/decoder-transport.ts";
import { summarizeAgentEvent } from "../orchestrator/agent-event-summary.ts";

const current = process.argv.includes("--current");
const directory = resolve(process.argv.slice(2).find(arg => !arg.startsWith("--")) ?? fileURLToPath(new URL("../.dist/strip-evaluation-20261111/samples/qr_foveacam", import.meta.url)));
const load = side => JSON.parse(readFileSync(resolve(directory, `${side}-06.json`), "utf8")).readout;
const eyes = { L: load("L"), R: load("R") };
if (current) {
  // Decode the archived raw cameras ONCE; every timing below then uses those
  // same outputs, keeping numerical work outside the transport comparison.
  const { createServer } = await import("vite");
  const server = await createServer({ configFile: false, server: { middlewareMode: true, hmr: false, ws: false }, optimizeDeps: { noDiscovery: true, entries: [] }, resolve: { alias: { "@lib": fileURLToPath(new URL("../lib", import.meta.url)) } } });
  try {
    const { readLinearGrid } = await server.ssrLoadModule(fileURLToPath(new URL("../orchestrator/chip-grid-reader.ts", import.meta.url)));
    for (const [side, name] of [["L", "left"], ["R", "right"]]) {
      const data = gunzipSync(readFileSync(new URL(`../test/fixtures/chip-grid/154425-${name}.gray.gz`, import.meta.url)));
      eyes[side] = { ok: false, circle: null, grid: readLinearGrid({ data, width: 1440, height: 1080, channels: 1 }) };
    }
  } finally { await server.close(); }
}
const previous = { L: null, R: eyes.R };
const delta = packDecoderEyes(eyes, previous);
const event = { session: "mirror-link", event: { kind: "telemetry", patch: { ring: eyes } } };
const medianMs = run => {
  for (let i = 0; i < 10; i++) run();
  const times = Array.from({ length: 60 }, () => { const start = performance.now(); run(); return performance.now() - start; }).sort((a, b) => a - b);
  return +times[Math.floor(times.length / 2)].toFixed(3);
};
const workerWire = packDecoderReadout(eyes.L);
const result = {
  source: directory,
  gridSource: current ? "Current decoder, archived 154425 left/right.gray.gz; decoded once before timing" : "Archived readout JSON",
  sourceFrames: Object.fromEntries(Object.entries(eyes).map(([side, readout]) => [side, readout.source])),
  bytes: {
    leftJson: Buffer.byteLength(JSON.stringify(eyes.L)),
    leftOriginalClone: serialize(eyes.L).byteLength,
    leftPackedClone: serialize(workerWire).byteLength,
    previousBothEyesClone: serialize(eyes).byteLength,
    changedEyeClone: serialize(delta).byteLength,
    previousAgentJson: Buffer.byteLength(JSON.stringify(event)),
    summarizedAgentJson: Buffer.byteLength(JSON.stringify(summarizeAgentEvent(event))),
  },
  medianMs: {
    previousWorkerClone: medianMs(() => structuredClone(eyes.L)),
    packedWorkerClone: medianMs(() => structuredClone(workerWire)),
    packTransferCloneUnpack: medianMs(() => { const transfer = []; const wire = packDecoderReadout(eyes.L, transfer); unpackDecoderReadout(structuredClone(wire, { transfer })); }),
    previousBothEyesRendererClone: medianMs(() => structuredClone(eyes)),
    changedEyeRendererClone: medianMs(() => structuredClone(delta)),
    changedEyeRendererCloneAndMerge: medianMs(() => mergeDecoderEyes(eyes, structuredClone(delta))),
    previousAgentSerialization: medianMs(() => JSON.parse(JSON.stringify(event))),
    summarizedAgentSerialization: medianMs(() => JSON.parse(JSON.stringify(summarizeAgentEvent(event)))),
  },
};
console.log(JSON.stringify(result, null, 2));
