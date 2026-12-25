// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The page's side of its one frame surface. Pixels never come here except as an
// asked-for snapshot. spec: docs/spec/orchestration/frame-surface.md

import { shallowReadonly, shallowRef } from "vue";
import type { PaneSource } from "@lib/projection/descriptor.js";
import SurfaceWorker from "./surface.worker.ts?worker&inline";
import type { FromSurface, Pixels, RingSpec, Snapshot, SourceStats, ToSurface } from "./protocol.js";
import type { Stages } from "./stages.js";

declare global {
  interface Window {
    /** Path of the ring reader addon, set by the preload of windows with rings. */
    foveaRingReader?: string;
  }
}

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

const stats = shallowRef<Readonly<Record<number, SourceStats>>>({});
const rate = shallowRef<number>();
const renderer = shallowRef<{ name: "webgl2" | "2d"; reason?: string }>();
const rings = new Map<number, RingEvents>();
const snapshots = new Map<number, (snapshot: Snapshot | null) => void>();
let worker: Worker | undefined;
let last = 0;

function receive({ data: message }: MessageEvent<FromSurface>): void {
  switch (message.t) {
    case "frame":
      return rings.get(message.source)?.frame(message.width, message.height);
    case "closed":
      return rings.get(message.source)?.closed();
    case "failing":
      return rings.get(message.source)?.failing(message.reads, message.error);
    case "stats":
      return void (stats.value = message.sources);
    case "rate":
      return void (rate.value = message.hz);
    case "renderer":
      if (message.reason) console.warn(`surface: drawing on the CPU. ${message.reason}`);
      return void (renderer.value = { name: message.name, reason: message.reason });
    case "snapshot":
      snapshots.get(message.id)?.(message.snapshot);
      return void snapshots.delete(message.id);
  }
}

function send(message: ToSurface, transfer: Transferable[] = []): void {
  if (!worker) {
    worker = new SurfaceWorker();
    worker.onmessage = receive;
    worker.onerror = (event) => console.error("surface worker:", event.message);
    worker.postMessage({ t: "start", reader: window.foveaRingReader } satisfies ToSurface);
  }
  worker.postMessage(message, transfer);
}

const close = (source: number) => () => {
  rings.delete(source);
  send({ t: "close", source });
};

export const surface = {
  /** Meters of every open ring, twice a second. */
  stats: shallowReadonly(stats),
  /** Animation frames per second of this window. */
  rate: shallowReadonly(rate),
  /** How the surface draws. */
  renderer: shallowReadonly(renderer),

  openRing(ring: RingSpec, events: RingEvents) {
    const source = ++last;
    rings.set(source, events);
    send({ t: "ring", source, ring });
    return { source, close: close(source) };
  },

  /** A picture the page has; `put` replaces it. The pixels are handed over. */
  openPixels() {
    const source = ++last;
    return { source, put: (pixels: Pixels) => send({ t: "pixels", source, pixels }, [pixels.data]), close: close(source) };
  },

  /** Takes the canvas over for good. */
  attach(element: HTMLCanvasElement) {
    const view = ++last;
    const canvas = element.transferControlToOffscreen();
    send({ t: "view", view, canvas }, [canvas]);
    return {
      size: (width: number, height: number) => send({ t: "size", view, width, height }),
      show: (source: number, other: number | null, stages: Stages) => send({ t: "show", view, source, other, stages }),
      detach: () => send({ t: "unview", view }),
    };
  },

  /** Counts a feed's frames, twice a second. */
  framesOf: (feed: FrameFeed | null | undefined) => (feed ? stats.value[feed.ring]?.frames : undefined),

  /** A copy of the frame a source shows. */
  snapshot(source: number): Promise<Snapshot | null> {
    const id = ++last;
    return new Promise((resolve) => {
      snapshots.set(id, resolve);
      send({ t: "snapshot", id, source });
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
  start: () => void (worker ?? send({ t: "close", source: 0 })),
};
