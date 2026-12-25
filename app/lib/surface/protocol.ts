// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Between a window and its surface worker. Nothing here is sent per frame.
// spec: docs/spec/orchestration/frame-surface.md#protocol

import type { FrameMeta } from "@lib/orchestrator/protocol.js";
import type { PictureFormat, Stages } from "./stages.js";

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
  /** `reader` is the ring reader addon, absent in a window without rings. */
  | { t: "start"; reader?: string }
  /** Serves ring reads to the page through this port. */
  | { t: "port"; port: MessagePort }
  | { t: "ring"; source: number; ring: RingSpec }
  | { t: "pixels"; source: number; pixels: Pixels }
  | { t: "close"; source: number }
  | { t: "view"; view: number; canvas: OffscreenCanvas }
  | { t: "size"; view: number; width: number; height: number }
  | { t: "show"; view: number; source: number; other: number | null; stages: Stages }
  | { t: "unview"; view: number }
  | { t: "snapshot"; id: number; source: number };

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
  /** Age at present; absent without a trusted sensor time. */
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
  | { t: "failing"; source: number; reads: number; error: string }
  | { t: "stats"; sources: Record<number, SourceStats> }
  | { t: "rate"; hz: number }
  | { t: "renderer"; name: "webgl2" | "2d"; reason?: string }
  | { t: "snapshot"; id: number; snapshot: Snapshot | null };
