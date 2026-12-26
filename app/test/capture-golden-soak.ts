// Golden bytes for the capture worker: deterministic synthetic raw/center pipes
// (every frame of a stream carries one fill byte, so the stack is independent of
// which frames land in the burst) through the real worker and core/Vision. The
// hashes cover every held preview and every saved file.

import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { Pipe, cleanup } from "core";
import * as Graph from "core/Graph";
import { createCaptureNode, type CaptureNodeHandle } from "@orchestrator/capture-node";
import { setGraph } from "@orchestrator/graph";
import { buildCaptureWorker } from "./capture-worker-build";

setGraph(Graph);

const STREAM: Record<string, string> = { "golden/left": "left", "golden/right": "right", "golden/center": "center", "golden/single": "single" };

type Spec = { id: string; pixelFormat: string; dtype: "U8" | "U16"; width: number; height: number; channels: number; fill: number; significantBits: number };
const P = Pipe as unknown as {
  advertise(spec: Record<string, unknown>): number;
  connect(id: string): { shmName: string };
  disconnect(id: string): number;
  close(id: string): void;
  drop(id: string): void;
  offerFrame(id: string, w: number, h: number, byte: number): void;
};

const SPECS: Spec[] = [
  { id: "golden/left", pixelFormat: "BayerRG12p", dtype: "U16", width: 64, height: 48, channels: 1, fill: 5, significantBits: 12 },
  { id: "golden/right", pixelFormat: "Mono12p", dtype: "U16", width: 64, height: 48, channels: 1, fill: 10, significantBits: 12 },
  { id: "golden/center", pixelFormat: "RGBA8", dtype: "U8", width: 80, height: 60, channels: 4, fill: 200, significantBits: 8 },
  { id: "golden/single", pixelFormat: "BayerGB8", dtype: "U8", width: 40, height: 30, channels: 1, fill: 77, significantBits: 8 },
];
const byId = new Map(SPECS.map(s => [s.id, s]));
const bytes = (s: Spec) => s.width * s.height * s.channels * (s.dtype === "U16" ? 2 : 1);
const H_L = [1.1, 0.05, 2, -0.03, 0.95, 1, 0.0002, 0, 1];
const H_R = [0.9, -0.04, -1.5, 0.02, 1.05, 3, 0, 0.0003, 1];

function streamInit(id: string) {
  const s = byId.get(id)!;
  return {
    shmName: P.connect(id).shmName,
    maxBytes: bytes(s),
    channels: s.channels,
    bytesPerElement: s.dtype === "U16" ? 2 : 1,
    significantBits: s.significantBits,
    pixelFormat: s.pixelFormat,
  };
}

function connectAll(ids: string[]) {
  return () => ({
    streams: Object.fromEntries(ids.map(id => [STREAM[id], streamInit(id)])),
    release: () => { for (const id of ids) P.disconnect(id); },
  });
}

function sha(data: Uint8Array | ArrayBuffer): string {
  return createHash("sha256").update(data instanceof ArrayBuffer ? new Uint8Array(data) : data).digest("hex").slice(0, 16);
}

async function hashTree(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const walk = async (d: string): Promise<void> => {
    for (const entry of await readdir(d, { withFileTypes: true })) {
      const path = join(d, entry.name);
      if (entry.isDirectory()) await walk(path);
      else out[relative(dir, path)] = sha(await readFile(path));
    }
  };
  await walk(dir);
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

async function previews(node: CaptureNodeHandle, manifest: Record<string, unknown>): Promise<Record<string, string | null>> {
  const out: Record<string, string | null> = {};
  for (const [name, entry] of Object.entries(manifest)) {
    const count = Array.isArray(entry) ? entry.length : 1;
    for (let i = 0; i < count; i++) {
      const p = await node.getPreview(name, Array.isArray(entry) ? i : undefined);
      out[`${name}[${i}]`] = p ? `${p.shape.join("x")}x${p.channels}:${sha(p.data!)}` : null;
    }
  }
  return out;
}

async function withFrames<T>(run: () => Promise<T>): Promise<T> {
  const timer = setInterval(() => {
    for (const s of SPECS) P.offerFrame(s.id, s.width, s.height, s.fill);
  }, 1);
  try { return await run(); } finally { clearInterval(timer); }
}

const meta = (i: number) => ({ volt: { x: i, y: -i }, "volt.unit": "volt" });

describe("capture worker golden bytes", () => {
  it("produces identical previews, manifests and saved files", async () => {
    for (const s of SPECS) {
      P.advertise({
        id: s.id, pixelFormat: s.pixelFormat, dtype: s.dtype, width: s.width, height: s.height,
        channels: s.channels, stride: bytes(s) / s.height, bytesPerFrame: bytes(s), ringDepth: 8,
      });
    }
    const dirs: string[] = [];
    const tree = async (save: (dir: string) => Promise<void>) => {
      const dir = await mkdtemp(join(tmpdir(), "fovea-golden-"));
      dirs.push(dir);
      await save(dir);
      return hashTree(dir);
    };
    const result: Record<string, unknown> = {};
    const workerFile = await buildCaptureWorker();
    try {
      const triple = createCaptureNode({
        id: "capture/golden",
        graphInputs: { left: "golden/left", right: "golden/right", center: "golden/center" },
        acquireStreams: connectAll(["golden/left", "golden/right", "golden/center"]),
        workerFile,
      });
      const plan = (i: number) => ({
        reset: i === 0,
        indexed: true,
        stackCount: 3,
        wide: i === 0 ? { sensor_size: { width: 80, height: 60 } } : undefined,
        metaOnly: { fovea: { Q: [1, 0, 0, 1], baseline: 200 } },
        center: { stream: "center", rect: { x: 10, y: 5, width: 30, height: 20 } },
        stacks: [
          { stream: "left", resource: "left", H: H_L, meta: meta(i) },
          { stream: "right", resource: "right", H: H_R, meta: meta(-i) },
        ],
        diff: ["left", "right"] as [string, string],
      });
      let manifest: Record<string, unknown> = {};
      for (let i = 0; i < 2; i++) manifest = await withFrames(() => triple.capture(plan(i)));
      result.rasterManifest = manifest;
      result.rasterOrder = Object.keys(manifest);
      result.rasterPreviews = await previews(triple, manifest);
      result.rasterFiles = await tree(dir => triple.save(dir, "png"));

      await withFrames(() => triple.capture(plan(0), true));
      const published = await triple.publishPending(true);
      result.png16Manifest = published;
      result.png16Order = Object.keys(published);
      result.png16Files = await tree(dir => triple.save(dir, "png", true));

      const preview = {
        artifacts: [{ name: "notes.txt", content: "golden" }],
        frames: Object.fromEntries((["left", "center", "right"] as const).map((name, i) => [name, {
          data: new Uint8Array(8 * 6 * 4).map((_, k) => (k * (i + 3)) & 0xff).buffer,
          shape: [6, 8], channels: 4, dtype: "U8" as const, pixelFormat: "RGBA8" as const, meta: { name },
        }])) as never,
      };
      result.previewManifest = await triple.stagePreview(preview);
      result.previewFiles = await tree(dir => triple.save(dir, "png"));
      await triple.stop();

      const single = createCaptureNode({
        id: "capture/golden-single",
        graphInputs: { single: "golden/single" },
        acquireStreams: connectAll(["golden/single"]),
        workerFile,
      });
      const singleManifest = await withFrames(() => single.capture({
        reset: true,
        indexed: false,
        stackCount: 4,
        wide: { capture: "raw-stack" },
        stacks: [{ stream: "single", resource: "sensor", meta: { capture: "raw-stack" } }],
      }));
      result.singleManifest = singleManifest;
      result.singleOrder = Object.keys(singleManifest);
      result.singlePreviews = await previews(single, singleManifest);
      result.singleFiles = await tree(dir => single.save(dir, "tiff"));
      await single.stop();
    } finally {
      for (const s of SPECS) { P.close(s.id); P.drop(s.id); }
      for (const dir of dirs) await rm(dir, { recursive: true, force: true });
      cleanup();
    }
    expect(result).toMatchSnapshot();
  });
});
