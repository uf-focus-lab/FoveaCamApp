// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Capture worker entry: drains 1..N raw bursts (plus an optional 8-bit center
// frame), stacks them at full bit depth, and holds the resources until save or
// discard. core/Vision and the reader addon load from parent-resolved paths, so
// the pure helpers below import without native code.
// spec: docs/spec/orchestration/capture-recording.md#capture-node

import { isMainThread, parentPort, workerData, type MessagePort } from "node:worker_threads";
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { resolve as resolvePath } from "node:path";
import type { Mat } from "core/Vision";
import type { FramePayload, Serializable } from "@lib/orchestrator/protocol.js";
import { pngSampleEncoding, stagePreviewResources, type PreviewCapture } from "@lib/capture-preview.js";
import { PIXEL_FORMATS, cvBayerPrefix } from "../../docs/schema/pixel-formats.js";
import type { SeqRead } from "./recorder-node.js";
import type { VisionShmReader } from "./vision-shm-reader.js";
import type { CaptureAccessories } from "./accessories.js";

export const DEFAULT_BURST_TIMEOUT_MS = 10_000;
const PROGRESS_INTERVAL_MS = 250;

/** A raw stream the worker stacks: full bit depth, FIFO-drained. */
export interface CaptureStreamInit {
  shmName: string;
  maxBytes: number;
  channels: number;
  bytesPerElement: number;
  /** The sensor's true bit depth: the stack scales by 1/(2^bits − 1). */
  significantBits: number;
  pixelFormat: string;
}

/** An 8-bit latest-wins stream read once per shot. */
export interface CaptureCenterInit {
  shmName: string;
  maxBytes: number;
  channels: number;
}

export type CaptureStreams = Record<string, CaptureStreamInit | CaptureCenterInit>;

export type Rect = { x: number; y: number; width: number; height: number };

/** One shot over named streams. Resource order: wide, meta-only, center, stacks, diff. */
export interface CapturePlan {
  /** Clear the held resources first (and hold `wide`). */
  reset: boolean;
  /** Accumulate each resource as an array (raster) instead of replacing it. */
  indexed: boolean;
  stackCount: number;
  burstTimeoutMs?: number;
  /** Meta for `wide`, held on reset with the full center frame when one is read. */
  wide?: Serializable;
  metaOnly?: Record<string, Serializable>;
  /** Read one fresh frame of `stream` and hold its `rect` slice as `center`. */
  center?: { stream: string; rect: Rect };
  /** Stack `stream`, demosaic to 16-bit RGBA, warp by `H` when present. */
  stacks: { stream: string; resource: string; H?: number[]; meta: Serializable }[];
  /** Per stream, the earliest frame timestamp the shot may use; the frames used are then named in the metadata. */
  notBeforeNs?: Record<string, bigint>;
  /** Hold `diff` of two stacked resources. */
  diff?: [string, string];
}

export type CaptureIn =
  | { type: "capture"; runId: number; streams: CaptureStreams; plan: CapturePlan; unpublished?: true }
  | { type: "getPreview"; reqId: number; resource: string; index?: number }
  | { type: "stagePreview"; reqId: number; capture: PreviewCapture; unpublished?: true }
  | { type: "publishPending"; reqId: number; png16?: true; accessories?: CaptureAccessories }
  | { type: "save"; reqId: number; path: string; format: string; png16?: true }
  | { type: "discard"; reqId: number; unpublished?: true };

export type CaptureOut =
  | { type: "reading-done"; runId: number }
  | { type: "captured"; runId: number; manifest: Record<string, Serializable>; bursts: Record<string, number>; stackMs: number }
  | { type: "progress"; runId: number; delivered: Record<string, number>; expected: number }
  | { type: "preview"; reqId: number; payload: FramePayload | null }
  | { type: "staged"; reqId: number; manifest: Record<string, Serializable> }
  | { type: "published"; reqId: number; manifest: Record<string, Serializable> }
  | { type: "saved"; reqId: number }
  | { type: "discarded"; reqId: number }
  | { type: "error"; runId?: number; reqId?: number; message: string; code?: string; stack?: string; bursts?: Record<string, number> };

export interface CaptureWorkerData {
  capture: true;
  visionEntry: string;
  readerPath: string;
}

type CaptureReader = VisionShmReader & { readSeqInto(handle: unknown, dst: Uint8Array, seq: bigint): SeqRead };
export type CaptureNative = { vision: typeof import("core/Vision"); reader: CaptureReader };

export interface BurstCfg {
  /** FIFO read of `wantSeq` into `dst`. */
  read(wantSeq: bigint): SeqRead;
  dst: Uint8Array;
  bytesFor(width: number, height: number): number;
  /** One in-order frame; `view` is overwritten by the next read. */
  onFrame(view: Uint8Array, seq: bigint, width: number, height: number, timestampNs: bigint): void;
  onDrop(n: number): void;
  delay(): Promise<void>;
  /** First seq to request: the producer's latest + 1, so only fresh frames stack. */
  startSeq: bigint;
  count: number;
  /** Skip frames stamped earlier, and frames without a timestamp. */
  notBeforeNs?: bigint;
  /** True once the shot's deadline has passed; the burst then returns short. */
  expired?(): boolean;
}

/** Grab up to `count` consecutive fresh frames; fewer iff the pipe closed or the deadline passed.
 *  @remarks Loss contract: spec docs/spec/orchestration/capture-recording.md#grabburst */
export async function grabBurst(cfg: BurstCfg): Promise<number> {
  let want = cfg.startSeq;
  let got = 0;
  while (got < cfg.count) {
    if (cfg.expired?.()) return got;
    const r = cfg.read(want);
    if (r === null) continue;
    if ("closed" in r) return got;
    if ("notYet" in r) {
      await cfg.delay();
      continue;
    }
    if ("gone" in r) {
      cfg.onDrop(Number(r.oldestSeq - want));
      want = r.oldestSeq;
      continue;
    }
    const timestampNs = r.meta?.deviceTimestamp ?? 0n;
    if (cfg.notBeforeNs !== undefined && timestampNs < cfg.notBeforeNs) {
      want = r.seq + 1n;
      continue;
    }
    const len = typeof r.bytes === "number" ? r.bytes : cfg.bytesFor(r.width, r.height);
    cfg.onFrame(cfg.dst.subarray(0, len), r.seq, r.width, r.height, timestampNs);
    want = r.seq + 1n;
    got += 1;
  }
  return got;
}

/** Indexed → append to the resource's array and return its index; otherwise replace (−1). */
export function accumulate<T>(store: Map<string, T | T[]>, name: string, entry: T, indexed: boolean): number {
  if (!indexed) {
    store.set(name, entry);
    return -1;
  }
  const existing = store.get(name);
  const arr = Array.isArray(existing) ? existing : [];
  if (!Array.isArray(existing)) store.set(name, arr);
  arr.push(entry);
  return arr.length - 1;
}

/** Resource → meta (an array for an indexed resource), in insertion order. */
export function manifestOf<T>(store: Map<string, T | T[]>, metaOf: (entry: T) => Serializable): Record<string, Serializable> {
  const out: Record<string, Serializable> = {};
  for (const [name, entry] of store)
    out[name] = (Array.isArray(entry) ? entry.map((e) => metaOf(e)) : metaOf(entry)) as Serializable;
  return out;
}

/** Clamp a crop rect into a W×H frame (integer, at least 1×1). */
export function clampRect(r: Rect, width: number, height: number): Rect {
  const x = Math.max(0, Math.min(Math.round(r.x), width - 1));
  const y = Math.max(0, Math.min(Math.round(r.y), height - 1));
  const w = Math.max(1, Math.min(Math.round(r.width), width - x));
  const h = Math.max(1, Math.min(Math.round(r.height), height - y));
  return { x, y, width: w, height: h };
}

/** Stream names in burst order: the center first, then the stacks. */
export function planPorts(plan: CapturePlan): string[] {
  return [...(plan.center ? [plan.center.stream] : []), ...plan.stacks.map((s) => s.stream)];
}

const BAYER_RGB_CODES: Record<string, string> = Object.fromEntries(
  PIXEL_FORMATS.filter((f) => f.bayer !== null).map((f) => [f.name, `${cvBayerPrefix(f.bayer!)}2RGB`]),
);

type Image = Mat<Uint8Array> | Mat<Uint16Array> | Mat<Float32Array>;
type Entry = { image?: Image; meta?: Serializable; sensorBitDepth?: number; artifact?: string };
type Store = Map<string, Entry | Entry[]>;

/** A frame a shot used: its sequence in the pipe and its capture time on the host steady clock. */
export type CapturedFrame = { seq: number; timestamp_ns: string };
const capturedFrame = (seq: bigint, timestampNs: bigint): CapturedFrame => ({ seq: Number(seq), timestamp_ns: timestampNs.toString() });

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const makeMat = <T extends ArrayBufferView>(arr: T, shape: number[], channels: number) =>
  Object.assign(arr, { shape, channels }) as unknown as Mat<never>;

type WorkerPort = Pick<MessagePort, "postMessage"> & { on(event: "message", cb: (m: CaptureIn) => void): unknown };

export function runCaptureWorker(port: WorkerPort, { vision: V, reader }: CaptureNative): void {
  const cv = V as unknown as Record<string, (...args: unknown[]) => Image>;

  let store: Store = new Map();
  let pendingStore: { resources: Store; append: boolean } | null = null;

  const post = (message: CaptureOut, transfer: ArrayBuffer[] = []) => port.postMessage(message, transfer);
  const reportError = (fields: { runId?: number; reqId?: number; code?: string; bursts?: Record<string, number> }, error: unknown) =>
    post({
      type: "error",
      ...fields,
      message: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
    });

  /** Honest RGBA (red = channel 0); OpenCV has no BayerXX2RGBA. */
  function makeRGBA(mat: Image, format: string): Image {
    const code = BAYER_RGB_CODES[format];
    if (code) return cv.cvtColor(cv.cvtColor(mat, code), "RGB2RGBA");
    switch (mat.channels) {
      case 1: return cv.cvtColor(mat, "GRAY2RGBA");
      case 3: return cv.cvtColor(mat, "RGB2RGBA");
      case 4: return mat;
      default: throw new Error(`Unsupported format: ${format} with ${mat.channels} channels`);
    }
  }

  /** cv::imwrite expects BGR order. */
  function toSaveBGR(image: Image, keepAlpha: boolean | undefined): Image {
    switch (image.channels) {
      case 4: return cv.cvtColor(image, keepAlpha ? "RGBA2BGRA" : "RGBA2BGR");
      case 3: return cv.cvtColor(image, "RGB2BGR");
      default: return image;
    }
  }

  const prepareStore = (reset: boolean | undefined): Store =>
    reset ? new Map() : new Map([...store].map(([name, entry]) => [name, Array.isArray(entry) ? [...entry] : entry]));

  function holdStore(next: Store, unpublished: true | undefined, append = false): void {
    if (unpublished) pendingStore = { resources: next, append };
    else store = next;
  }

  async function stackStream(s: CaptureStreamInit, count: number, notBeforeNs: bigint | undefined, expired: () => boolean, onProgress: (n: number) => void) {
    const h = reader.open(s.shmName);
    const dst = new Uint8Array(s.maxBytes);
    const alpha = 1 / ((1 << s.significantBits) - 1);
    let acc: Mat<Float32Array> | null = null;
    let grabbed = 0;
    const frames: CapturedFrame[] = [];
    try {
      let startSeq = 1n;
      try {
        const latest = BigInt(reader.latestSeq(h));
        startSeq = latest > 0n ? latest + 1n : 1n;
      } catch { /* empty ring: start at 1 */ }
      grabbed = await grabBurst({
        dst,
        startSeq,
        count,
        notBeforeNs,
        expired,
        bytesFor: (w, hh) => w * hh * s.channels * s.bytesPerElement,
        read: (want) => reader.readSeqInto(h, dst, want),
        delay: () => sleep(1),
        onDrop: () => {},
        onFrame: (view, seq, w, hh, timestampNs) => {
          const elements = w * hh * s.channels;
          const typed = s.bytesPerElement > 1 ? new Uint16Array(view.buffer, view.byteOffset, elements) : view.subarray(0, elements);
          const fp = V.convertType(makeMat(typed, [hh, w], s.channels), "32F", alpha, 0);
          if (acc === null) acc = fp;
          else for (let i = 0; i < acc.length; i++) acc[i] += fp[i];
          frames.push(capturedFrame(seq, timestampNs));
          onProgress(frames.length);
        },
      });
    } finally {
      try { reader.close(h); } catch { /* already closed */ }
    }
    const image = acc as Mat<Float32Array> | null;
    if (image !== null && grabbed > 0) for (let i = 0; i < image.length; i++) image[i] /= grabbed;
    return { image, grabbed, frames };
  }

  async function readCenter(c: CaptureCenterInit, notBeforeNs: bigint | undefined, expired: () => boolean, onProgress: (n: number) => void) {
    const h = reader.open(c.shmName);
    const dst = new Uint8Array(c.maxBytes);
    try {
      let lastSeq = BigInt(reader.latestSeq(h));
      for (;;) {
        const r = reader.readInto(h, dst, lastSeq);
        if (r !== null) {
          if ("closed" in r) return null;
          const timestampNs = r.meta?.deviceTimestamp ?? 0n;
          if (notBeforeNs !== undefined && timestampNs < notBeforeNs) {
            lastSeq = r.seq;
            if (expired()) return null;
            continue;
          }
          const copy = dst.slice(0, r.width * r.height * c.channels);
          onProgress(1);
          return { image: makeMat(copy, [r.height, r.width], c.channels) as Mat<Uint8Array>, frames: [capturedFrame(r.seq, timestampNs)] };
        }
        if (expired()) return null;
        await sleep(2);
      }
    } finally {
      try { reader.close(h); } catch { /* already closed */ }
    }
  }

  async function runCapture({ runId, streams, plan, unpublished }: Extract<CaptureIn, { type: "capture" }>) {
    const t0 = performance.now();
    const count = plan.stackCount;
    const timeoutMs = plan.burstTimeoutMs && plan.burstTimeoutMs > 0 ? plan.burstTimeoutMs : DEFAULT_BURST_TIMEOUT_MS;
    const deadline = performance.now() + timeoutMs;
    const expired = () => performance.now() > deadline;

    const ports = planPorts(plan);
    const delivered: Record<string, number> = Object.fromEntries(ports.map((p) => [p, 0]));
    let lastProgress = 0;
    const reportProgress = (force: boolean) => {
      const t = performance.now();
      if (!force && t - lastProgress < PROGRESS_INTERVAL_MS) return;
      lastProgress = t;
      post({ type: "progress", runId, delivered: { ...delivered }, expected: count });
    };
    const progress = (port: string) => (n: number) => {
      delivered[port] = n;
      reportProgress(false);
    };

    let stacked: Awaited<ReturnType<typeof stackStream>>[];
    let centerRead: Awaited<ReturnType<typeof readCenter>>;
    try {
      const center = plan.center;
      [centerRead, ...stacked] = await Promise.all([
        center ? readCenter(streams[center.stream], plan.notBeforeNs?.[center.stream], expired, progress(center.stream)) : Promise.resolve(null),
        ...plan.stacks.map((s) => stackStream(streams[s.stream] as CaptureStreamInit, count, plan.notBeforeNs?.[s.stream], expired, progress(s.stream))),
      ]) as [typeof centerRead, ...Awaited<ReturnType<typeof stackStream>>[]];
    } catch (e) {
      post({ type: "reading-done", runId });
      reportError({ runId }, e);
      return;
    }
    const centerRaw = centerRead?.image ?? null;
    /** Names the frames of a shot with a start bound. */
    const withFrames = (meta: Serializable | undefined, frames: CapturedFrame[]): Serializable | undefined =>
      plan.notBeforeNs ? { ...(meta as object | undefined), frames } : meta;
    const bursts: Record<string, number> = {};
    plan.stacks.forEach((s, i) => (bursts[s.stream] = stacked[i].grabbed));
    if (plan.center) bursts[plan.center.stream] = centerRaw ? 1 : 0;
    post({ type: "reading-done", runId });
    reportProgress(true);

    if (stacked.some((s) => s.grabbed < count) || (plan.center && centerRaw === null)) {
      const detail = ports
        .map((p) => `${p} delivered ${bursts[p]}/${p === plan.center?.stream ? 1 : count}`)
        .join(", ");
      const reason = expired()
        ? `capture burst timed out after ${timeoutMs}ms`
        : "capture burst incomplete (a stream ended or was replaced during the shot)";
      reportError({ runId, bursts, code: "no_frames" }, new Error(`${reason}: ${detail}`));
      return;
    }

    try {
      const { reset, indexed } = plan;
      const next = prepareStore(reset || unpublished);
      if (reset && plan.wide !== undefined)
        accumulate<Entry>(next, "wide", { ...(centerRaw && { image: centerRaw }), meta: plan.wide }, false);
      for (const [name, meta] of Object.entries(plan.metaOnly ?? {})) accumulate<Entry>(next, name, { meta }, indexed);
      if (plan.center && centerRaw) {
        const rect = clampRect(plan.center.rect, centerRaw.shape[1]!, centerRaw.shape[0]!);
        const meta = withFrames(undefined, centerRead!.frames);
        accumulate<Entry>(next, "center", { image: V.slice(centerRaw, rect), ...(meta !== undefined && { meta }) }, indexed);
      }
      const images = new Map<string, Image>();
      plan.stacks.forEach((s, i) => {
        const stream = streams[s.stream] as CaptureStreamInit;
        let image = makeRGBA(V.convertType(stacked[i].image!, "16U"), stream.pixelFormat);
        if (s.H) image = V.wrapPerspective(image, makeMat(new Float64Array(s.H), [3, 3], 1));
        images.set(s.resource, image);
        accumulate<Entry>(next, s.resource, { image, meta: withFrames(s.meta, stacked[i].frames), sensorBitDepth: stream.significantBits }, indexed);
      });
      if (plan.diff) {
        const [a, b] = plan.diff;
        accumulate<Entry>(next, "diff", { image: V.diff(images.get(a)!, images.get(b)!, true) }, indexed);
      }
      const manifest = manifestOf(next, (e) => (e && e.meta !== undefined ? e.meta : null));
      holdStore(next, unpublished, !reset);
      post({ type: "captured", runId, manifest, bursts, stackMs: performance.now() - t0 });
    } catch (e) {
      reportError({ runId }, e);
    }
  }

  function getPreview({ reqId, resource, index }: Extract<CaptureIn, { type: "getPreview" }>): void {
    try {
      const entry = store.get(resource);
      const e = Array.isArray(entry) ? entry[index ?? entry.length - 1] : entry;
      if (!e?.image) {
        post({ type: "preview", reqId, payload: null });
        return;
      }
      const m8 = e.image instanceof Uint8Array ? e.image : V.convertType(e.image, "8U");
      const data = new Uint8Array(m8.buffer, m8.byteOffset, m8.byteLength).slice().buffer;
      post({ type: "preview", reqId, payload: { data, shape: m8.shape, channels: m8.channels } }, [data]);
    } catch (e) {
      reportError({ reqId }, e);
    }
  }

  async function saveImage(image: Image, path: string, png16: true | undefined) {
    const encoding = png16 ? pngSampleEncoding(image as Uint8Array | Uint16Array, 16) : null;
    const samples = encoding && encoding.sample_scale !== 1 ? V.convertType(image, "16U", encoding.sample_scale, 0) : image;
    if (!(await V.save(toSaveBGR(samples, png16), path))) throw new Error(`Could not write capture image: ${path}`);
  }

  function imageMetadata(entry: Entry, png16: true | undefined): Serializable | undefined {
    const { image, meta, sensorBitDepth } = entry;
    if (!png16 || !image) return meta;
    const fields = meta && typeof meta === "object" && !Array.isArray(meta) &&
      !ArrayBuffer.isView(meta) && !(meta instanceof ArrayBuffer) ? meta :
      meta == null ? {} : { metadata: meta };
    return {
      ...fields, channels: image.channels, ...pngSampleEncoding(image as Uint8Array | Uint16Array, 16),
      ...(sensorBitDepth === undefined ? {} : { sensor_bit_depth: sensorBitDepth }),
    };
  }

  async function save({ reqId, path, format, png16 }: Extract<CaptureIn, { type: "save" }>) {
    try {
      if (png16 && format !== "png") throw new Error("Checker captures require 16-bit PNG");
      mkdirSync(path, { recursive: true });
      const tasks: Promise<unknown>[] = [];
      const write = (file: string, entry: Entry) => {
        const meta = imageMetadata(entry, png16);
        if (entry.artifact !== undefined) tasks.push(Promise.resolve().then(() => writeFile(file, entry.artifact!)));
        if (meta !== undefined)
          tasks.push(Promise.resolve().then(() => writeFile(`${file}.json`, JSON.stringify(meta, null, 2))));
        if (entry.image) tasks.push(saveImage(entry.image, `${file}.${format}`, png16));
      };
      // A preview staged while this save yields may replace entries; retire only what was saved.
      const saving = [...store].map(([name, items]) => ({ name, items, count: Array.isArray(items) ? items.length : undefined }));
      for (const { name, items } of saving) {
        if (Array.isArray(items)) {
          const directory = resolvePath(path, name);
          mkdirSync(directory, { recursive: true });
          const pad = Math.max(2, items.length.toString().length);
          items.forEach((entry, i) => write(resolvePath(directory, i.toString().padStart(pad, "0")), entry));
        } else write(resolvePath(path, name), items);
      }
      // Settle every write first: a failed quick capture terminates its worker right after.
      const failure = (await Promise.allSettled(tasks)).find((r) => r.status === "rejected");
      if (failure) throw (failure as PromiseRejectedResult).reason;
      for (const { name, items, count } of saving)
        if (store.get(name) === items && (!Array.isArray(items) || items.length === count)) store.delete(name);
      post({ type: "saved", reqId });
    } catch (e) {
      reportError({ reqId }, e);
    }
  }

  function publishPending({ reqId, png16, accessories }: Extract<CaptureIn, { type: "publishPending" }>): void {
    if (!pendingStore) {
      reportError({ reqId }, new Error("Capture has no prepared resources"));
      return;
    }
    const { resources, append } = pendingStore;
    pendingStore = null;
    if (accessories)
      accumulate<Entry>(resources, "accessories", { meta: accessories.document }, accessories.indexed);
    if (append) {
      // A save may have consumed the previous raster meanwhile: append only this shot.
      for (const [name, entry] of resources) {
        if (Array.isArray(entry)) for (const item of entry) accumulate(store, name, item, true);
        else accumulate(store, name, entry, false);
      }
    } else store = resources;
    post({ type: "published", reqId, manifest: manifestOf(store, (e) => imageMetadata(e, png16) ?? null) });
  }

  port.on("message", (m: CaptureIn) => {
    switch (m.type) {
      case "capture": return void runCapture(m);
      case "getPreview": return getPreview(m);
      case "stagePreview":
        try {
          const next: Store = new Map();
          const manifest = stagePreviewResources(next, m.capture,
            (frame) => makeMat(new Uint8Array(frame.data), frame.shape, frame.channels) as Image);
          holdStore(next, m.unpublished);
          post({ type: "staged", reqId: m.reqId, manifest });
        } catch (e) { reportError({ reqId: m.reqId }, e); }
        return;
      case "publishPending": return publishPending(m);
      case "save": return void save(m);
      case "discard":
        if (m.unpublished) pendingStore = null;
        else store.clear();
        return post({ type: "discarded", reqId: m.reqId });
    }
  });
}

if (!isMainThread && parentPort && (workerData as Partial<CaptureWorkerData> | null)?.capture) {
  const { visionEntry, readerPath } = workerData as CaptureWorkerData;
  const requireNative = createRequire(import.meta.url);
  runCaptureWorker(parentPort, { vision: requireNative(visionEntry), reader: requireNative(readerPath) });
}
