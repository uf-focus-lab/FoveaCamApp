// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Between a window and its surface worker. Nothing here is sent per frame, except what a
// held ring says of each.
// spec: docs/spec/orchestration/frame-surface.md#protocol

import type { FrameMeta } from "@lib/orchestrator/protocol.js";
import type { HelperName } from "./helpers.js";
import type { Develop, PictureFormat, Stages } from "./stages.js";

/** A page's request, with a port, to its window's preload: connect it to the worker. */
export const SURFACE_PORT = "fovea:surface-port";
/** The preload's word to the page that the worker itself failed. */
export const SURFACE_DOWN = "fovea:surface-down";

/** From the preload to the worker it created: the reader once, then each granted ring. */
export interface SurfaceBoot {
  /** Path of the ring reader addon, absent in a window without rings. */
  reader?: string;
  /** Name of a ring that the orchestrator connected for this window. */
  granted?: string;
}

export interface RingSpec {
  shmName: string;
  /** Bytes of a ring slot; the reader refuses a smaller buffer. */
  bytes: number;
  format: PictureFormat;
  width: number;
  height: number;
}

export interface Pixels {
  data: ArrayBuffer;
  width: number;
  height: number;
  format: PictureFormat;
}

export type ToSurface =
  /** Serves ring reads to the page through this port. */
  | { t: "port"; port: MessagePort }
  /** Starts one of the page's own workers; its messages go through `port`. */
  | { t: "helper"; id: number; name: HelperName; port: MessagePort }
  | { t: "helper-end"; id: number }
  | { t: "ring"; source: number; ring: RingSpec }
  | { t: "pixels"; source: number; pixels: Pixels }
  /** Reads a ring's every frame and keeps the last `frames`; the page hears of each (`held`). */
  | { t: "hold"; source: number; ring: RingSpec; frames: number }
  /** Shows a held frame as the picture of `source`. */
  | { t: "pick"; hold: number; seq: number; source: number; develop?: Develop }
  /** A held frame's pixels, or how bright it is. */
  | { t: "measure"; id: number; hold: number; seq: number; want: "pixels" }
  | { t: "measure"; id: number; hold: number; seq: number; want: "level"; black: number }
  | { t: "close"; source: number }
  | { t: "view"; view: number; canvas: OffscreenCanvas }
  | { t: "size"; view: number; width: number; height: number }
  | { t: "show"; view: number; source: number; other: number | null; stages: Stages }
  | { t: "unview"; view: number }
  | { t: "snapshot"; id: number; sources: number[] };

export interface SourceStats {
  /** Frames read since the ring opened. */
  frames: number;
  seq: number;
  /** Frames shown per second. */
  hz: number;
  /** Frames the producer published per second. */
  sourceHz: number;
  /** Published frames per frame shown. */
  coalesce: number;
  convertMs?: number;
  /** Age when it reached the screen; absent without a trusted sensor time. */
  ageMs?: number;
  gen: number;
  retries: number;
  bytes: number;
  /** Since the last frame. */
  idleMs: number;
}

export interface Snapshot extends Pixels {
  meta: FrameMeta;
}

export type FromSurface =
  /** The first frame of a source, or one of another size. */
  | { t: "frame"; source: number; width: number; height: number }
  | { t: "closed"; source: number }
  | { t: "held"; source: number; width: number; height: number; meta: FrameMeta }
  /** Null once the frame is no longer held. */
  | { t: "measured"; id: number; result: Pixels | number | null }
  | { t: "failing"; source: number; reads: number; error: string }
  /** Why a view cannot be drawn, once per streak, and null when it is drawn again. */
  | { t: "view"; view: number; error: string | null }
  /** Always sent, so the page can tell a stopped worker. */
  | { t: "stats"; sources: Record<number, SourceStats> }
  | { t: "rate"; hz: number }
  /** Why nothing can be drawn, or null. */
  | { t: "gpu"; error: string | null }
  | { t: "helper-error"; id: number; message: string }
  | { t: "down"; message: string }
  | { t: "snapshot"; id: number; snapshots: (Snapshot | null)[] };
