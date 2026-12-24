// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Composable capture facility: the capture machinery (node wiring, on-demand
// per-shot raw L/R acquire, telemetry, the command surface, and the
// recording-vs-capture exclusivity guard) so any triple-holding session opts in
// with config. Includes the reverse-order acquire unwind and the burst-timeout
// forwarding.
// spec: docs/spec/orchestration/capture-recording.md#capture-helper

import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import {
  createCaptureNode,
  planOf,
  type CaptureNodeHandle,
  type CaptureNodeOptions,
  type CaptureShot,
  type CaptureSingleShot,
  type CaptureStreamInit,
  type CaptureStreams,
} from "@orchestrator/capture-node";
import { leasePipe, type PipeBroker, type PipeLease } from "@orchestrator/pipe-session";
import type { RawPipeRegistry, RawGeometrySource } from "@orchestrator/raw-pipe";
import { acquireRawPipes } from "@orchestrator/raw-recording";
import { significantBits } from "@lib/util/dtype";
import type { PixelFormat } from "core/Aravis";
import type { FramePayload, Serializable } from "@lib/orchestrator/protocol";
import type { PreviewCapture } from "@lib/capture-preview";
import type { SessionConnectors } from "@lib/connector/types";
import { captureAccessories, type CaptureAccessories } from "./accessories.js";

/** A held center pipe the capture worker one-shot reads (the session's already-
 *  connected undistort/convert pipe — 8-bit BGRA, latest-wins). null until the
 *  session's activation has connected it. */
export interface CaptureCenterPipe {
  shmName: string;
  maxBytes: number;
  channels: number;
}

/** The two raw camera leases capture stacks (L/R). Matches the lease camera
 *  object (satisfies both the raw geometry spec and the native attach handle). */
export type CaptureLeases = Record<"left" | "right", RawGeometrySource>;

/** A short capture-burst ring depth for the per-shot advertise. Exported so a
 *  session can PRE-ACQUIRE the same raw pipes at activation: the per-shot
 *  acquire then finds the entry and only bumps its refcount, keeping the ring
 *  allocation (and its native attach) off the shot path. */
export const CAPTURE_RING_DEPTH = 8;

/** A server-owned snapshot of additional disk-backed resources. */
export interface CaptureAttachment {
  manifest?: Record<string, Serializable>;
  png16?: true;
  save(path: string): Promise<void>;
  release(): void;
}

/** Claim a fresh sibling directory, including concurrent saves. */
export async function reserveCaptureDirectory(path: string): Promise<string> {
  await mkdir(dirname(path), { recursive: true });
  for (let suffix = 0; ; suffix++) {
    const candidate = suffix ? `${path}-${suffix + 1}` : path;
    try {
      await mkdir(candidate);
      return candidate;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
}

export interface CaptureHelperDeps {
  /** Graph node id — `capture/<session>` (compose via `nodeId.win`). */
  id: string;
  /** Broker for the on-demand per-shot raw L/R connects. */
  broker: PipeBroker;
  /** Refcounted raw-pipe registry (shared process-wide with recording). */
  rawPipes: RawPipeRegistry;
  /** Stable graph input pipe ids (wiring only — the actual raw connect is
   *  per-shot). Triple: L/R raw + the session's `center` undistort/convert pipe
   *  id. Single (degenerate): the one selected camera's raw pipe id. */
  graphInputs: { left: string; right: string; center: string } | { single: string };
  /** TRIPLE mode: the two raw camera leases (L/R), or null when the session is
   *  not active. Omit for single-stream mode. */
  cameras?(): CaptureLeases | null;
  /** TRIPLE mode: the session's already-connected center pipe (undistort/
   *  convert), or null when not connected. Omit for single-stream mode. */
  centerPipe?(): CaptureCenterPipe | null;
  /** SINGLE-STREAM mode: the ONE selected camera lease. Its
   *  PRESENCE switches the helper to single-stream composition. The capture
   *  REUSES the session's `select` lease — it NEVER acquires its own camera —
   *  and returns null when no camera is selected (→ capture refuses cleanly). */
  camera?(): RawGeometrySource | null;
  /** App-specific per-shot snapshot: the calibration-derived transforms +
   *  per-resource metadata for the whole shot (single-stream apps return a
   *  `CaptureSingleShot`). Return null when the session is not ready to capture
   *  (→ the command rejects "Capture not ready"). */
  snapshot(reset: boolean, indexed: boolean): CaptureShot | CaptureSingleShot | null;
  /** Exclusivity: true while a recording is active. Capture is
   *  refused while true — capture and recording share the raw pipe ids. */
  recordingActive(): boolean;
  /** Whether this shot uses the full-bundle 16-bit PNG encoding. */
  png16?(): boolean;
  attachments?(signal: AbortSignal): CaptureAttachment | null | Promise<CaptureAttachment | null>;
  /** The accessories asked to describe themselves at each capture. */
  connectors(): SessionConnectors;
  /** Publish the capture telemetry patch (session `s.telemetry`). */
  telemetry(patch: { captureBusy?: boolean; capture_meta?: Record<string, Serializable> }): void;
  /** Test seam: capture node factory (default: the real one). */
  createNode?: (options: CaptureNodeOptions) => CaptureNodeHandle;
}

export interface SaveShotOptions {
  /** Save these displayed pixels instead of taking a shot. */
  preview?: PreviewCapture;
  /** Stored verbatim in `accessories.json`. */
  note?: string;
  signal?: AbortSignal;
  /** Runs once the frames are in, before anything is written; throw to drop the shot. */
  verify?(): void;
}

export interface SavedShot {
  path: string;
  manifest: Record<string, Serializable>;
}

export interface CaptureHelper {
  /** True while a shot is in flight — the recording side reads this for the
   *  reciprocal exclusivity guard (`startRecording` refuses while capturing). */
  readonly capturing: boolean;
  readonly saving: boolean;
  /** The in-flight shot's promise (idle → resolved). Session teardown awaits
   *  this before tearing down the vision worker + pipes. */
  readonly activeCapture: Promise<void>;
  /** Build the (idle) capture node — call once on activate. */
  build(): void;
  /** Run ONE capture shot (the mixin `captureShot`). `tag` present ⇒ accumulate
   *  an indexed (raster) resource; absent/0 ⇒ fresh accumulation. Rejects when
   *  not ready or while a recording is active. */
  captureShot(tag?: number): Promise<void>;
  quickCapture(path: string, preview?: PreviewCapture): Promise<string>;
  /** One shot straight to disk; `path` gains a suffix when it exists. */
  saveShot(path: string, options: SaveShotOptions): Promise<SavedShot>;
  /** Stage displayed pixels; never acquire a raw stream or trigger a shot. */
  stagePreviewCapture(capture: PreviewCapture): Promise<void>;
  /** Pull one held resource downconverted to 8-bit BGRA (mixin
   *  `getCapturePreview`). */
  getPreview(resource: string, index?: number): Promise<FramePayload | null>;
  /** Persist the pending capture to disk and clear it (mixin `saveCapture`). */
  save(path: string, format: string): Promise<void>;
  /** Discard the pending capture (mixin `discardCapture`). */
  discard(): Promise<void>;
  /** Terminate the node's worker + retire its graph row (call on drain, AFTER
   *  `activeCapture` settles). */
  stop(): Promise<void>;
}

/** One connected raw stream → the worker's per-stream init. */
function streamInitFrom(conn: {
  shmName: string;
  spec: {
    pixelFormat: string;
    dtype: string;
    channels: number;
    bytesPerFrame: number;
    maxBytes?: number;
  };
}): CaptureStreamInit {
  return {
    shmName: conn.shmName,
    maxBytes: conn.spec.maxBytes ?? conn.spec.bytesPerFrame,
    channels: conn.spec.channels,
    bytesPerElement: conn.spec.dtype === "U16" ? 2 : 1,
    significantBits: significantBits(conn.spec.pixelFormat as PixelFormat),
    pixelFormat: conn.spec.pixelFormat,
  };
}

/** 3×3 identity (flat, row-major) — the degraded (no-wrap) fovea homography. */
const IDENTITY_H = [1, 0, 0, 0, 1, 0, 0, 0, 1];

/** A degraded capture shot for a triple-holder that has no per-frame mirror
 *  pose to derive fovea homographies from. The L/R foveae stack the raw sensors
 *  WITHOUT a perspective wrap (identity H — `wrapPerspective` is a no-op), the
 *  center is the FULL undistorted frame (an over-sized rect the worker clamps to
 *  the frame), and `capture_meta` states the degradation explicitly. Every triple-
 *  holder can produce this uniformly without coupling capture to its control
 *  loop's volt tracking. */
export function rawTripleShot(opts: {
  reset: boolean;
  indexed: boolean;
  stackCount: number;
  /** Human note for `capture_meta` (why the wrap is absent — e.g.
   *  "no undistort (extrinsic pre-calibration)" or "raw stacks, no pose"). */
  note?: string;
}): CaptureShot {
  const note = opts.note ?? "raw stacks (no per-frame mirror pose)";
  const modeMeta: Serializable = { capture: "raw-stack", wrap: "none", note };
  return {
    reset: opts.reset,
    indexed: opts.indexed,
    stackCount: opts.stackCount,
    H_L: [...IDENTITY_H],
    H_R: [...IDENTITY_H],
    // Over-sized rect → the worker's `clampRect` clamps it to the actual center
    // frame, yielding the full frame without main knowing its dims.
    rect: { x: 0, y: 0, width: 1e9, height: 1e9 },
    meta: {
      wide: opts.reset ? modeMeta : undefined,
      fovea: modeMeta,
      left: modeMeta,
      right: modeMeta,
    },
  };
}

/** A degraded SINGLE-STREAM shot: stack the one selected camera's raw full-depth
 *  sensor into ONE held resource, UNWRAPPED (no fovea homography, no center
 *  slice, no diff). `capture_meta`
 *  states the raw-stack mode explicitly. Every single-camera session (calibrate-
 *  intrinsic) produces this uniformly. */
export function rawSingleShot(opts: {
  reset: boolean;
  indexed: boolean;
  stackCount: number;
  /** Held-resource name (default "sensor"). */
  resource?: string;
  /** Human note for `capture_meta`. */
  note?: string;
}): CaptureSingleShot {
  const note = opts.note ?? "raw sensor stack (single camera)";
  const modeMeta: Serializable = { capture: "raw-stack", wrap: "none", note };
  return {
    reset: opts.reset,
    indexed: opts.indexed,
    stackCount: opts.stackCount,
    resource: opts.resource ?? "sensor",
    meta: {
      wide: opts.reset ? modeMeta : undefined,
      single: modeMeta,
    },
  };
}

export function createCaptureHelper(deps: CaptureHelperDeps): CaptureHelper {
  let node: CaptureNodeHandle | null = null;
  let activeCapture: Promise<void> = Promise.resolve();
  let capturing = false;
  let publication = Promise.resolve();
  let heldAttachment: CaptureAttachment | null = null;
  let heldPng16 = false;
  const pendingSaves = new Set<Promise<void>>();
  function replaceAttachment(next: CaptureAttachment | null): void {
    heldAttachment?.release();
    heldAttachment = next;
  }
  function withPublishedCapture<T>(run: () => Promise<T>): Promise<T> {
    const operation = publication.then(run);
    publication = operation.then(() => {}, () => {});
    return operation;
  }

  async function captureWithAttachments(
    run: () => Promise<unknown>,
    collect: boolean = true,
  ): Promise<CaptureAttachment | null> {
    if (!collect || !deps.attachments) {
      await run();
      return null;
    }
    const controller = new AbortController();
    const base = Promise.resolve().then(run).catch(error => {
      controller.abort(error);
      throw error;
    });
    const sidecars = Promise.resolve().then(() => deps.attachments?.(controller.signal) ?? null);
    const [resource, collected] = await Promise.allSettled([base, sidecars]);
    if (resource.status === "rejected") {
      if (collected.status === "fulfilled") collected.value?.release();
      throw resource.reason;
    }
    if (collected.status === "rejected") throw collected.reason;
    return collected.value;
  }

  function stage(
    current: CaptureNodeHandle,
    run: () => Promise<unknown>,
    reset: boolean,
    accessories: Promise<CaptureAccessories | null>,
    previewPng16?: boolean,
  ): Promise<void> {
    const png16 = (previewPng16 ?? deps.png16?.()) === true;
    capturing = true;
    deps.telemetry({ captureBusy: true });
    const operation = (async () => {
      let attachment: CaptureAttachment | null = null;
      try {
        attachment = await captureWithAttachments(run, reset);
        const asked = await accessories;
        await withPublishedCapture(async () => {
          const nextPng16 = png16 || attachment?.png16 === true || (!reset && heldPng16);
          const manifest = await current.publishPending(nextPng16 || undefined, asked ?? undefined);
          heldPng16 = nextPng16;
          if (reset) {
            replaceAttachment(attachment);
            attachment = null;
          }
          deps.telemetry({ capture_meta: { ...manifest, ...heldAttachment?.manifest } });
        });
      } catch (error) {
        await current.discard(true).catch(() => {});
        attachment?.release();
        throw error;
      }
    })().finally(() => {
      capturing = false;
      deps.telemetry({ captureBusy: false });
    });
    activeCapture = operation.then(() => {}, () => {});
    return operation;
  }
  const createNode = deps.createNode ?? createCaptureNode;

  /** One shot straight to disk on a private worker: the capture held for the
   *  preview window is neither replaced nor saved. */
  async function saveShot(path: string, { preview, note, signal, verify }: SaveShotOptions): Promise<SavedShot> {
    if (!node) throw new Error("Capture not ready");
    if (capturing) throw new Error("Capture already in progress");
    if (!preview && deps.recordingActive())
      throw new Error("Cannot capture while a recording is active");
    const shot = preview ? null : deps.snapshot(true, false);
    if (!preview && !shot) throw new Error("Capture not ready");
    const accessories = captureAccessories(deps.connectors(), preview ? "preview" : "shot", { note });
    const png16 = (preview?.png16 ?? deps.png16?.()) === true;
    capturing = true;
    deps.telemetry({ captureBusy: true });
    let attachment: CaptureAttachment | null | undefined;
    let saved = "";
    let manifest: Record<string, Serializable> = {};
    const operation = (async () => {
      const quick = createNode({
        id: `${deps.id}/quick`,
        graphInputs: deps.graphInputs,
        acquireStreams,
      });
      const cancel = () => void quick.stop();
      signal?.addEventListener("abort", cancel, { once: true });
      try {
        signal?.throwIfAborted();
        attachment = await captureWithAttachments(() =>
          preview ? quick.stagePreview(preview, true) : quick.capture(planOf(shot!), true));
        manifest = await quick.publishPending(png16 || attachment?.png16 || undefined, (await accessories) ?? undefined);
        signal?.throwIfAborted();
        verify?.();
        // The shot is complete: a cancel from here on lets the save finish.
        signal?.removeEventListener("abort", cancel);
        saved = await reserveCaptureDirectory(path);
        await attachment?.save(saved);
        if (png16 || attachment?.png16) await quick.save(saved, "png", true);
        else await quick.save(saved, "png");
      } catch (error) {
        if (saved) {
          const message = error instanceof Error ? error.message : String(error);
          throw new Error(`${message} (partial capture: ${saved})`, { cause: error });
        }
        throw signal?.aborted ? signal.reason : error;
      } finally {
        signal?.removeEventListener("abort", cancel);
        await quick.stop();
      }
    })().finally(() => {
      attachment?.release();
      capturing = false;
      deps.telemetry({ captureBusy: false });
    });
    // Teardown waits for settlement, including cleanup, without inheriting
    // a save error that would skip stopping the session or releasing leases.
    activeCapture = operation.then(() => {}, () => {});
    await operation;
    return { path: saved, manifest };
  }

  /** Per-shot connect: acquire the raw producers (shared with recording), lease
   *  them, add the session's center pipe; a throw unwinds in reverse. */
  function acquireStreams() {
    let cameras: Record<string, RawGeometrySource> | null;
    let center: CaptureCenterPipe | null = null;
    if (deps.camera) {
      const camera = deps.camera();
      if (!camera) throw new Error("capture: no camera selected");
      cameras = { single: camera };
    } else {
      cameras = deps.cameras?.() ?? null;
      center = deps.centerPipe?.() ?? null;
      if (!cameras || !center) throw new Error("capture: session not active");
    }
    const raw = acquireRawPipes(deps.rawPipes, { ...cameras }, CAPTURE_RING_DEPTH);
    const leases: PipeLease[] = [];
    const release = () => {
      for (const lease of leases.splice(0).reverse()) lease.release();
      raw.release();
    };
    try {
      const streams: CaptureStreams = {};
      for (const [name, acq] of Object.entries(raw.pipes)) {
        const lease = leasePipe(deps.broker, acq.pipeId);
        leases.push(lease);
        streams[name] = streamInitFrom(lease.handle);
      }
      if (center) streams.center = { shmName: center.shmName, maxBytes: center.maxBytes, channels: center.channels };
      return { streams, release };
    } catch (err) {
      release();
      throw err;
    }
  }

  return {
    get capturing() {
      return capturing;
    },
    get saving() {
      return pendingSaves.size > 0;
    },
    get activeCapture() {
      return activeCapture;
    },

    build() {
      // `camera` present ⇒ single-stream (degenerate) mode; else the triple.
      node = createNode({
        id: deps.id,
        graphInputs: deps.graphInputs,
        acquireStreams,
      });
    },

    async captureShot(tag?: number): Promise<void> {
      if (!node) throw new Error("Capture not ready");
      if (capturing) throw new Error("Capture already in progress");
      // EXCLUSIVITY: capture and recording advertise the SAME
      // `camera/<serial>/raw` ids; capture's per-shot advertise/retire would
      // clobber an active recording's pipes. Refuse cleanly (typed error →
      // renderer). Single-threaded, so the flag read is race-free.
      if (deps.recordingActive())
        throw new Error("Cannot capture while a recording is active");
      // `tag` absent OR 0 starts a fresh accumulation; a present tag accumulates
      // an indexed resource (raster).
      const reset = tag === undefined || tag === 0;
      const indexed = tag !== undefined;
      const shot = deps.snapshot(reset, indexed);
      if (!shot) throw new Error("Capture not ready");
      const accessories = captureAccessories(deps.connectors(), "shot", { tag });
      const currentNode = node;
      await stage(currentNode, () => currentNode.capture(planOf(shot), true), reset, accessories);
    },

    async quickCapture(path: string, preview?: PreviewCapture): Promise<string> {
      return (await saveShot(path, { preview })).path;
    },

    saveShot,

    async stagePreviewCapture(capture: PreviewCapture): Promise<void> {
      if (!node) throw new Error("Capture not ready");
      if (capturing) throw new Error("Capture already in progress");
      const currentNode = node;
      const accessories = captureAccessories(deps.connectors(), "preview");
      await stage(currentNode, () => currentNode.stagePreview(capture, true), true, accessories, capture.png16);
    },

    async getPreview(resource: string, index?: number): Promise<FramePayload | null> {
      return node ? node.getPreview(resource, index) : null;
    },

    async save(path: string, format: string): Promise<void> {
      const current = node;
      // A stage may prepare new bytes while saving. Its promotion is queued
      // behind this save, so the node and attachments refer to the same shot.
      const operation = withPublishedCapture(async () => {
        if (heldPng16 && format.toLowerCase() !== "png")
          throw new Error("Checker captures require 16-bit PNG");
        await heldAttachment?.save(path);
        if (heldPng16) await current?.save(path, "png", true);
        else await current?.save(path, format);
        replaceAttachment(null);
        heldPng16 = false;
        deps.telemetry({ capture_meta: {} });
      });
      pendingSaves.add(operation);
      try {
        await operation;
      } finally {
        pendingSaves.delete(operation);
      }
    },

    async discard(): Promise<void> {
      const current = node;
      await withPublishedCapture(async () => {
        await current?.discard();
        replaceAttachment(null);
        heldPng16 = false;
        deps.telemetry({ capture_meta: {} });
      });
    },

    async stop(): Promise<void> {
      const current = node;
      node = null;
      await activeCapture;
      await publication;
      replaceAttachment(null);
      await current?.stop();
    },
  };
}
