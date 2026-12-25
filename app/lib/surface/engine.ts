// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The surface worker's loop: each animation frame it reads the newest frame of
// every open ring once and draws the views whose picture or stages changed.
// spec: docs/spec/orchestration/frame-surface.md#loop

import type { FrameMeta } from "@lib/orchestrator/protocol.js";
import { rateOf } from "@lib/util/frame-rate.js";
import type { FromSurface, Pixels, RingSpec, Snapshot, SourceStats, ToSurface } from "./protocol.js";
import type { Renderer, Slot } from "./renderer.js";
import { isClosed, type ReaderAddon, type ReaderHandle } from "./ring-reader.js";
import { levelOf } from "./level.js";
import { CHANNELS, type Picture, type PictureFormat, type Stages } from "./stages.js";

/** Failed reads in a row before the window is told, once. */
const FAILING_READS = 10;
const STATS_MS = 500;
/** A context lost for longer is reported. */
const CONTEXT_GRACE_MS = 2000;
const RATE_FRAMES = 13;
/** One slow reading is a busy worker; this many in a row are a slower display. */
const SLOWER_READINGS = 10;
const SMOOTHING = 0.8;
/** How often the rings are looked at between animation frames. */
export const ARRIVAL_MS = 1;
/** Without an animation frame for this long the window is hidden. */
const HIDDEN_MS = 50;

type Reads = { handle: ReaderHandle; spec: RingSpec; back: ArrayBuffer; failed: number };
type Source = {
  slot: Slot;
  ring?: Reads;
  front?: ArrayBuffer;
  picture?: Picture;
  meta: FrameMeta;
  seq: bigint;
  /** On this worker's clock. */
  sensorAt?: number;
  readAt: number;
  capturedAt?: number;
  frames: number;
  periodMs?: number;
  sourcePeriodMs?: number;
  coalesce: number;
  ageMs?: number;
  gen: number;
  retries: number;
};
/** A ring whose last frames the page chooses from. */
type Hold = {
  handle: ReaderHandle;
  spec: RingSpec;
  keep: number;
  frames: Map<number, { data: ArrayBuffer; picture: Picture; meta: FrameMeta; sensorAt?: number }>;
  free: ArrayBuffer[];
  last: bigint;
  failed: number;
};
type View = {
  canvas: OffscreenCanvas;
  output: ImageBitmapRenderingContext;
  width: number;
  height: number;
  source?: number;
  other: number | null;
  stages: Stages;
  dirty: boolean;
  failed: boolean;
  /** The animation frame it was last drawn in. */
  drawnIn: number;
};

export interface SurfaceHost {
  post(message: FromSurface, transfer?: Transferable[]): void;
  reader(): ReaderAddon | null;
  webgl(events: { lost(): void; restored(): void }): Renderer | null;
  now(): number;
  requestFrame(run: (at: number) => void): void;
  /** Runs `run` after about `ARRIVAL_MS`. */
  soon(run: () => void): void;
}

const smooth = (previous: number | undefined, value: number) =>
  previous === undefined ? value : previous * SMOOTHING + value * (1 - SMOOTHING);

function pictureOn(data: ArrayBuffer, width: number, height: number, format: PictureFormat): Picture {
  const values = width * height * CHANNELS[format];
  return { data: format === "f32" ? new Float32Array(data, 0, values) : new Uint8Array(data, 0, values), width, height, format };
}

function copyOf({ data: { buffer, byteOffset, byteLength }, width, height, format }: Picture): Pixels {
  return { data: (buffer as ArrayBuffer).slice(byteOffset, byteOffset + byteLength), width, height, format };
}

export class SurfaceEngine {
  private readonly sources = new Map<number, Source>();
  private readonly holds = new Map<number, Hold>();
  private readonly views = new Map<number, View>();
  private readonly renderer: Renderer | null;
  /** Drawn since the last animation frame. */
  private presenting: Source[] = [];
  private readonly reports: ReturnType<typeof setInterval>;
  private stopped = false;
  private scheduled = false;
  private watching = false;
  /** Counts animation frames; `frameAt` is when the last one ran. */
  private frame = 0;
  private frameAt = 0;
  private times: number[] = [];
  private hz = 0;
  private slower = 0;
  private lostTimer?: ReturnType<typeof setTimeout>;

  constructor(private readonly host: SurfaceHost) {
    this.renderer = this.webgl();
    this.schedule();
    this.reports = setInterval(() => this.report(), STATS_MS);
  }

  /** Ends the loop and lets go of every ring. */
  stop(): void {
    this.stopped = true;
    clearInterval(this.reports);
    clearTimeout(this.lostTimer);
    for (const source of this.sources.values()) this.closeRing(source);
    for (const id of [...this.holds.keys()]) this.endHold(id);
    this.sources.clear();
    this.views.clear();
  }

  private webgl(): Renderer | null {
    const gpu = (error: string | null) => this.host.post({ t: "gpu", error });
    try {
      const renderer = this.host.webgl({
        lost: () => void (this.lostTimer ??= setTimeout(() => gpu("the GPU context was lost"), CONTEXT_GRACE_MS)),
        restored: () => {
          clearTimeout(this.lostTimer);
          this.lostTimer = undefined;
          gpu(null);
          this.refill();
        },
      });
      gpu(renderer ? null : "WebGL2 is not available");
      return renderer;
    } catch (error) {
      gpu(String(error));
      return null;
    }
  }

  private refill(): void {
    for (const { slot, picture } of this.sources.values()) if (picture) this.renderer?.upload(slot, picture);
    for (const view of this.views.values()) view.dirty = true;
    this.schedule();
  }

  handle(message: ToSurface): void {
    switch (message.t) {
      case "ring":
        return this.open(message.source, message.ring);
      case "pixels": {
        const { data, width, height, format } = message.pixels;
        const source = this.sources.get(message.source) ?? this.add(message.source);
        source.front = data;
        this.take(message.source, source, pictureOn(data, width, height, format));
        return this.schedule();
      }
      case "hold":
        return this.hold(message.source, message.ring, message.frames);
      case "pick":
        return this.pick(message);
      case "measure": {
        const picture = this.holds.get(message.hold)?.frames.get(message.seq)?.picture;
        const result = !picture ? null : message.want === "level" ? levelOf(picture, message.black) : copyOf(picture);
        return this.host.post({ t: "measured", id: message.id, result }, typeof result === "object" && result ? [result.data] : []);
      }
      case "close": {
        this.endHold(message.source);
        const source = this.sources.get(message.source);
        if (!source) return;
        this.closeRing(source);
        this.renderer?.release(source.slot);
        return void this.sources.delete(message.source);
      }
      case "view": {
        const { canvas } = message;
        const output = canvas.getContext("bitmaprenderer")!;
        return void this.views.set(message.view, { canvas, output, width: 0, height: 0, other: null, stages: {}, dirty: false, failed: false, drawnIn: -1 });
      }
      case "size":
        return this.edit(message.view, { width: message.width, height: message.height });
      case "show":
        return this.edit(message.view, { source: message.source, other: message.other, stages: message.stages });
      case "unview":
        return void this.views.delete(message.view);
      case "snapshot": {
        const snapshots = message.sources.map((id) => this.copyOf(this.sources.get(id)));
        return this.host.post({ t: "snapshot", id: message.id, snapshots }, snapshots.flatMap((s) => (s ? [s.data] : [])));
      }
    }
  }

  private copyOf(source: Source | undefined): Snapshot | null {
    if (!source?.picture) return null;
    return { ...copyOf(source.picture), meta: source.meta };
  }

  private edit(id: number, change: Partial<View>): void {
    const view = this.views.get(id);
    if (!view) return;
    Object.assign(view, change, { dirty: true });
    this.schedule();
  }

  private add(id: number): Source {
    const source: Source = { slot: {}, meta: {}, seq: 0n, readAt: this.host.now(), frames: 0, coalesce: 1, gen: 0, retries: 0 };
    this.sources.set(id, source);
    return source;
  }

  private open(id: number, spec: RingSpec): void {
    const reader = this.host.reader();
    const source = this.add(id);
    try {
      if (!reader) throw new Error("this window has no ring reader");
      source.ring = { handle: reader.open(spec.shmName), spec, back: new ArrayBuffer(spec.bytes), failed: 0 };
      source.front = new ArrayBuffer(spec.bytes);
    } catch (error) {
      return this.host.post({ t: "failing", source: id, reads: 1, error: String(error) });
    }
    this.schedule();
  }

  private hold(id: number, spec: RingSpec, keep: number): void {
    try {
      const reader = this.host.reader();
      if (!reader) throw new Error("this window has no ring reader");
      this.holds.set(id, { handle: reader.open(spec.shmName), spec, keep, frames: new Map(), free: [], last: 0n, failed: 0 });
    } catch (error) {
      return this.host.post({ t: "failing", source: id, reads: 1, error: String(error) });
    }
    this.schedule();
  }

  private endHold(id: number): void {
    const hold = this.holds.get(id);
    if (!hold) return;
    this.holds.delete(id);
    this.host.reader()?.close(hold.handle);
  }

  private keep(id: number, hold: Hold): void {
    const { spec, frames } = hold;
    const data = hold.free.pop() ?? new ArrayBuffer(spec.bytes);
    const read = this.host.reader()!.readInto(hold.handle, data, hold.last);
    if (!read || isClosed(read)) {
      hold.free.push(data);
      if (!read) return;
      this.endHold(id);
      return this.host.post({ t: "closed", source: id });
    }
    hold.last = read.seq;
    const { ageMs, ...rest } = read.meta ?? {};
    const meta = { ...rest, seq: Number(read.seq) };
    // A ring of packed samples states its rows in bytes.
    const width = spec.format === "bayer12p" ? spec.width : (read.width ?? spec.width), height = read.height ?? spec.height;
    frames.set(meta.seq, {
      data, meta, picture: pictureOn(data, width, height, spec.format),
      sensorAt: ageMs === undefined ? undefined : this.host.now() - ageMs,
    });
    if (frames.size > hold.keep) {
      const [oldest, { data: buffer }] = frames.entries().next().value!;
      frames.delete(oldest);
      hold.free.push(buffer);
    }
    this.host.post({ t: "held", source: id, width, height, meta });
  }

  private pick({ hold: from, seq, source: id, develop }: Extract<ToSurface, { t: "pick" }>): void {
    const hold = this.holds.get(from), frame = hold?.frames.get(seq);
    if (!hold || !frame) return;
    hold.frames.delete(seq);
    const source = this.sources.get(id) ?? this.add(id);
    if (source.front?.byteLength === hold.spec.bytes && hold.free.length < hold.keep) hold.free.push(source.front);
    source.front = frame.data;
    source.meta = frame.meta;
    source.sensorAt = frame.sensorAt;
    source.seq = BigInt(seq);
    this.take(id, source, { ...frame.picture, develop });
    this.schedule();
  }

  private closeRing(source: Source): void {
    if (source.ring) this.host.reader()?.close(source.ring.handle);
    source.ring = undefined;
  }

  /** `source` now shows `picture`. */
  private take(id: number, source: Source, picture: Picture): void {
    const { width, height } = source.picture ?? {};
    const now = this.host.now();
    if (source.frames++) source.periodMs = smooth(source.periodMs, now - source.readAt);
    source.picture = picture;
    source.readAt = now;
    this.renderer?.upload(source.slot, picture);
    for (const view of this.views.values()) if (view.source === id || view.other === id) view.dirty = true;
    if (width !== picture.width || height !== picture.height)
      this.host.post({ t: "frame", source: id, width: picture.width, height: picture.height });
  }

  private poll(id: number, source: Source, ring: Reads): void {
    const read = this.host.reader()!.readInto(ring.handle, ring.back, source.seq);
    if (!read) return;
    if (isClosed(read)) {
      this.closeRing(source);
      return this.host.post({ t: "closed", source: id });
    }
    [ring.back, source.front] = [source.front!, ring.back];
    const { ageMs, ...meta } = read.meta ?? {};
    const now = this.host.now();
    const published = source.seq ? Number(read.seq - source.seq) : 0;
    if (published > 0) {
      source.coalesce = smooth(source.coalesce, published);
      if (meta.tCapture !== undefined && source.capturedAt !== undefined)
        source.sourcePeriodMs = smooth(source.sourcePeriodMs, (meta.tCapture - source.capturedAt) / published);
    }
    source.capturedAt = meta.tCapture;
    source.sensorAt = ageMs === undefined ? undefined : now - ageMs;
    source.seq = read.seq;
    source.gen = read.gen;
    source.retries = read.retries;
    source.meta = { ...meta, seq: Number(read.seq) };
    const { spec } = ring;
    this.take(id, source, pictureOn(source.front, read.width ?? spec.width, read.height ?? spec.height, spec.format));
  }

  /** One failing ring is reported and leaves every other alone. */
  private guard(id: number, ring: { failed: number }, read: () => void): void {
    try {
      read();
      ring.failed = 0;
    } catch (error) {
      if (++ring.failed === FAILING_READS) this.host.post({ t: "failing", source: id, reads: ring.failed, error: String(error) });
    }
  }

  /** One failing view is reported and leaves every other alone. */
  private show(id: number, view: View): void {
    let error: string | null = null;
    try {
      this.draw(view);
    } catch (reason) {
      error = String(reason);
      view.dirty = false;
    }
    if (view.failed === !!error || view.dirty) return;
    view.failed = !!error;
    this.host.post({ t: "view", view: id, error });
  }

  private draw(view: View): void {
    if (!this.renderer) return;
    const a = view.source === undefined ? undefined : this.sources.get(view.source);
    if (!a?.picture || !view.width || !view.height) return;
    const b = view.other === null ? undefined : this.sources.get(view.other);
    // Two pictures show together or not at all.
    if (view.other !== null && !b?.picture) return;
    const bitmap = this.renderer.draw(a.slot, b?.slot ?? null, view.stages, view.width, view.height);
    if (!bitmap) return;
    if (view.canvas.width !== view.width) view.canvas.width = view.width;
    if (view.canvas.height !== view.height) view.canvas.height = view.height;
    view.output.transferFromImageBitmap(bitmap);
    view.dirty = false;
    view.drawnIn = this.frame;
    this.presenting.push(a);
  }

  private schedule(): void {
    if (this.scheduled || this.stopped) return;
    this.scheduled = true;
    this.host.requestFrame((at) => {
      this.scheduled = false;
      if (!this.stopped) this.tick(at);
    });
  }

  private tick(at: number): void {
    // What the last animation frame drew is on the screen now.
    for (const source of this.presenting.splice(0))
      if (source.sensorAt !== undefined) source.ageMs = smooth(source.ageMs, this.host.now() - source.sensorAt);
    this.frame++;
    this.frameAt = this.host.now();
    const reading = this.readAll();
    for (const [id, view] of this.views) if (view.dirty) this.show(id, view);
    this.measure(at);
    if (reading) this.watch();
    if (reading || !this.hz) this.schedule();
    else this.times = [];
  }

  private readAll(): boolean {
    let reading = false;
    for (const [id, source] of this.sources) {
      if (!source.ring) continue;
      reading = true;
      const { ring } = source;
      this.guard(id, ring, () => this.poll(id, source, ring));
    }
    return this.readHolds() || reading;
  }

  private readHolds(): boolean {
    for (const [id, hold] of this.holds) this.guard(id, hold, () => this.keep(id, hold));
    return this.holds.size > 0;
  }

  /** Draws a frame as it arrives, so that it makes the display's next refresh. */
  private watch(): void {
    if (this.watching) return;
    this.watching = true;
    this.host.soon(() => {
      this.watching = false;
      if (this.stopped) return;
      // What the page measures goes on in a hidden window; what it shows does not.
      if (this.host.now() - this.frameAt > HIDDEN_MS) return this.readHolds() ? this.watch() : undefined;
      if (!this.readAll()) return;
      // Twice in one refresh would be drawn for nothing.
      for (const [id, view] of this.views) if (view.dirty && view.drawnIn !== this.frame) this.show(id, view);
      this.watch();
    });
  }

  private measure(at: number): void {
    this.times.push(at);
    if (this.times.length < RATE_FRAMES) return;
    const hz = rateOf(this.times);
    this.times = [];
    if (!hz || Math.abs(hz - this.hz) <= 1) return void (this.slower = 0);
    if (hz < this.hz && ++this.slower < SLOWER_READINGS) return;
    this.slower = 0;
    this.host.post({ t: "rate", hz: (this.hz = hz) });
  }

  private report(): void {
    const now = this.host.now();
    const sources: Record<number, SourceStats> = {};
    const rate = (periodMs?: number) => (periodMs && periodMs > 0 ? 1000 / periodMs : 0);
    for (const [id, s] of this.sources)
      if (s.picture)
        sources[id] = {
          frames: s.frames, seq: Number(s.seq), hz: rate(s.periodMs), sourceHz: rate(s.sourcePeriodMs), coalesce: s.coalesce,
          convertMs: s.meta.convertMs, ageMs: s.ageMs, gen: s.gen, retries: s.retries, bytes: s.picture.data.byteLength, idleMs: now - s.readAt,
        };
    this.host.post({ t: "stats", sources });
  }
}
