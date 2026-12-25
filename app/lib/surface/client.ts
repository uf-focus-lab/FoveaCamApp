// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The page's side of its one frame surface. Pixels never come here except as an
// asked-for snapshot. spec: docs/spec/orchestration/frame-surface.md

import { computed, shallowReadonly, shallowRef } from "vue";
import type { FrameMeta } from "@lib/orchestrator/protocol.js";
import type { PaneSource } from "@lib/projection/descriptor.js";
// Emitted for the preload, which creates the worker.
import "./surface.worker.ts?worker&url";
import type { HelperName } from "./helpers.js";
import { SURFACE_DOWN, SURFACE_PORT, type FromSurface, type Pixels, type RingSpec, type Snapshot, type SourceStats, type ToSurface } from "./protocol.js";
import type { Develop, Stages } from "./stages.js";

/** What the surface shows. Changes with its ring and its frame size, never per frame. */
export interface FrameFeed {
  /** Where a live stream comes from, for a projection. */
  readonly source?: PaneSource;
  /** The surface's source. */
  readonly ring: number;
  readonly shape: readonly [height: number, width: number];
  readonly channels: number;
}

export interface RingEvents {
  /** The first frame, or one of another size. */
  frame(width: number, height: number): void;
  closed(): void;
  failing(reads: number, error: string): void;
}

/** A ring's last frames, kept in the worker until the page picks one to show. */
export interface HeldFrames {
  /** Shows the frame as the picture of a still. */
  pick(seq: number, still: number, develop?: Develop): void;
  /** Null once the frame is gone. */
  pixels(seq: number): Promise<Pixels | null>;
  /** The bright end of the frame about `black`, both as shares of full scale. */
  level(seq: number, black: number): Promise<number | null>;
  close(): void;
}

export interface HoldEvents {
  held(width: number, height: number, meta: FrameMeta): void;
  closed(): void;
  failing(reads: number, error: string): void;
}

/** A worker of the page's own, started by name. Used like a `Worker`. */
export interface Helper {
  onmessage: ((event: { data: any }) => void) | null;
  onerror: ((event: { message: string }) => void) | null;
  onmessageerror: (() => void) | null;
  postMessage(message: unknown, transfer?: Transferable[]): void;
  terminate(): void;
}

/** The meters come twice a second; a worker this late has stopped. */
const SILENT_MS = 5000;
const CLOCK_MS = 500;

const stats = shallowRef<Readonly<Record<number, SourceStats>>>({});
const statsAge = shallowRef(0);
const rate = shallowRef<number>();
/** Why the worker draws nothing although it runs. */
const gpu = shallowRef<string | null>(null);
const fault = shallowRef<string>();
const generation = shallowRef(0);
type Opened = { open: ToSurface; events: Partial<RingEvents & HoldEvents> };
const rings = new Map<number, Opened>();
const measures = new Map<number, (result: Pixels | number | null) => void>();
const snapshots = new Map<number, (snapshots: (Snapshot | null)[]) => void>();
const helpers = new Map<number, Helper>();
const views = new Map<number, (error: string | null) => void>();
let trouble: (message: string) => void = (message) => console.error(message);
let port: MessagePort | undefined;
let last = 0;
let heardAt: number | undefined;
let clock: ReturnType<typeof setInterval> | undefined;

function receive({ data: message }: MessageEvent<FromSurface>): void {
  switch (message.t) {
    case "frame":
      return rings.get(message.source)?.events.frame?.(message.width, message.height);
    case "closed":
      return rings.get(message.source)?.events.closed?.();
    case "held":
      return rings.get(message.source)?.events.held?.(message.width, message.height, message.meta);
    case "measured":
      measures.get(message.id)?.(message.result);
      return void measures.delete(message.id);
    case "failing":
      return rings.get(message.source)?.events.failing?.(message.reads, message.error);
    case "view":
      return views.get(message.view)?.(message.error);
    case "stats":
      heardAt = performance.now();
      statsAge.value = 0;
      return void (stats.value = message.sources);
    case "rate":
      return void (rate.value = message.hz);
    case "gpu":
      gpu.value = message.error;
      return message.error ? trouble(`Pictures stopped: ${message.error}.`) : undefined;
    case "snapshot":
      snapshots.get(message.id)?.(message.snapshots);
      return void snapshots.delete(message.id);
    case "helper-error":
      return helpers.get(message.id)?.onerror?.(message);
    case "down":
      return down(message.message);
  }
}

/** The worker starts over once; a second failure is shown until the window reloads. */
function down(reason: string): void {
  if (fault.value) return;
  disconnect();
  if (generation.value) {
    fault.value = reason;
    return trouble(`Pictures stopped: ${reason}. Reopen the window.`);
  }
  generation.value++;
  trouble(`Pictures were restarted: ${reason}.`);
  connect();
  for (const { open } of rings.values()) send(open);
}

function disconnect(): void {
  port?.close();
  port = undefined;
  clearInterval(clock);
  stats.value = {};
  gpu.value = null;
  for (const resolve of snapshots.values()) resolve([]);
  snapshots.clear();
  for (const resolve of measures.values()) resolve(null);
  measures.clear();
  views.clear();
  const lost = [...helpers.values()];
  helpers.clear();
  for (const helper of lost) helper.onerror?.({ message: "the surface worker stopped" });
}

function connect(): void {
  const { port1, port2 } = new MessageChannel();
  port = port1;
  port.onmessage = receive;
  window.postMessage(SURFACE_PORT, "*", [port2]);
  // The first start may take long to load; one that follows a failure may not.
  heardAt = generation.value ? performance.now() : undefined;
  let checkedAt = performance.now();
  clock = setInterval(() => {
    const now = performance.now();
    // A page that was itself asleep cannot judge.
    if (heardAt !== undefined && now - checkedAt > 2 * CLOCK_MS) heardAt = now;
    checkedAt = now;
    if (heardAt === undefined) return;
    const silent = now - heardAt;
    statsAge.value = silent > 2 * CLOCK_MS ? silent : 0;
    if (silent > SILENT_MS) down("the surface worker does not answer");
  }, CLOCK_MS);
}

function send(message: ToSurface, transfer: Transferable[] = []): void {
  if (fault.value) return;
  if (!port) connect();
  port!.postMessage(message, transfer);
}

if (typeof window !== "undefined")
  window.addEventListener?.("message", ({ source, data }) => {
    if (source === window && data?.t === SURFACE_DOWN) down(data.message);
  });

function openSource(open: ToSurface, events: Opened["events"]): void {
  rings.set((open as { source: number }).source, { open, events });
  send(open);
}

function measure<T extends Pixels | number>(message: { hold: number; seq: number } & ({ want: "pixels" } | { want: "level"; black: number })): Promise<T | null> {
  if (fault.value) return Promise.resolve(null);
  const id = ++last;
  return new Promise((resolve) => {
    measures.set(id, resolve as (result: Pixels | number | null) => void);
    send({ t: "measure", id, ...message });
  });
}

const close = (source: number) => () => {
  rings.delete(source);
  send({ t: "close", source });
};

export function openHelper(name: HelperName): Helper {
  const id = ++last;
  const { port1, port2 } = new MessageChannel();
  const helper: Helper = {
    onmessage: null,
    onerror: null,
    onmessageerror: null,
    postMessage: (message, transfer = []) => port1.postMessage(message, transfer),
    terminate() {
      port1.close();
      if (helpers.delete(id)) send({ t: "helper-end", id });
    },
  };
  port1.onmessage = (event) => helper.onmessage?.(event);
  port1.onmessageerror = () => helper.onmessageerror?.();
  helpers.set(id, helper);
  send({ t: "helper", id, name, port: port2 }, [port2]);
  return helper;
}

export const surface = {
  /** Meters of every open ring, twice a second. */
  stats: shallowReadonly(stats),
  /** Milliseconds the meters are late; 0 while they come. */
  statsAge: shallowReadonly(statsAge),
  /** Animation frames per second of this window. */
  rate: shallowReadonly(rate),
  /** Why no picture is drawn, or null. */
  fault: computed(() => fault.value ?? gpu.value),
  /** Changes when the surface started over: canvases and page pictures must be handed over anew. */
  generation: shallowReadonly(generation),

  /** Where failures are reported. */
  onTrouble: (report: (message: string) => void) => void (trouble = report),

  openRing(ring: RingSpec, events: RingEvents) {
    const source = ++last;
    openSource({ t: "ring", source, ring }, events);
    return { source, close: close(source) };
  },

  /** Reads every frame, also in a hidden window, and keeps the last `frames` for `HeldFrames`. */
  openHeld(ring: RingSpec, frames: number, events: HoldEvents): HeldFrames {
    const hold = ++last;
    openSource({ t: "hold", source: hold, ring, frames }, events);
    return {
      pick: (seq, still, develop) => send({ t: "pick", hold, seq, source: still, develop }),
      pixels: (seq) => measure<Pixels>({ hold, seq, want: "pixels" }),
      level: (seq, black) => measure<number>({ hold, seq, want: "level", black }),
      close: close(hold),
    };
  },

  /** A source that shows what is picked into it. */
  openStill() {
    const source = ++last;
    return { source, close: close(source) };
  },

  /** A picture the page has; `put` replaces it. The pixels are handed over. */
  openPixels() {
    const source = ++last;
    return { source, put: (pixels: Pixels) => send({ t: "pixels", source, pixels }, [pixels.data]), close: close(source) };
  },

  /** Takes the canvas over for good. `failing` hears why the view is not drawn, and null once it is. */
  attach(element: HTMLCanvasElement, failing: (error: string | null) => void = () => {}) {
    const view = ++last;
    const canvas = element.transferControlToOffscreen();
    views.set(view, failing);
    send({ t: "view", view, canvas }, [canvas]);
    return {
      size: (width: number, height: number) => send({ t: "size", view, width, height }),
      show: (source: number, other: number | null, stages: Stages) => send({ t: "show", view, source, other, stages }),
      detach() {
        views.delete(view);
        send({ t: "unview", view });
      },
    };
  },

  /** Counts a feed's frames, twice a second. */
  framesOf: (feed: FrameFeed | null | undefined) => (feed ? stats.value[feed.ring]?.frames : undefined),

  /** Copies of the frames these sources show at one moment; empty when the surface is down. */
  snapshot(sources: number[]): Promise<(Snapshot | null)[]> {
    if (fault.value) return Promise.resolve([]);
    const id = ++last;
    return new Promise((resolve) => {
      snapshots.set(id, resolve);
      send({ t: "snapshot", id, sources });
    });
  },

  /** A port that serves ring reads to `createShmClient`. */
  readPort(): MessagePort {
    const { port1, port2 } = new MessageChannel();
    send({ t: "port", port: port2 }, [port2]);
    port1.start();
    return port1;
  },

  /** Starts the worker, so `rate` gets measured. */
  start: () => void (port ?? send({ t: "close", source: 0 })),
};
