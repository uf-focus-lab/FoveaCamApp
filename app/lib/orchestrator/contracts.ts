// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Session contracts: the single source of truth shared by the orchestrator
// (which implements them) and the renderer (which imports their `typeof`).
// As each sub-app is migrated, add its contract here (or co-locate it in the
// module and re-export) so both ends stay in lock-step.

import { cmd, defineContract } from "./protocol.js";
import type { Command, FramePayload, FrameTopicStats, Serializable } from "./protocol.js";
import type { ControlStats } from "./control-meter.js";
import type { GraphTopology } from "./graph-contract.js";
import type { WorkloadSnapshot } from "./stats.js";
import type { ScanLimit } from "../scan-limit.js";
import type { PreviewCapture } from "../capture-preview";

/** Minimal camera descriptor — plain data, safe to cross the boundary. */
export type CameraInfo = {
  serial: string;
  model: string;
  vendor: string;
};

/** Rolling mean/max pair, the shape every perf-substrate stat publishes. */
export type Stat = { mean: number; max: number };

// --- recording mixin ---------------------------------------------------------
// Every app gets recording: this additive helper produces the
// `startRecording`/`stopRecording`/`recordingStats` telemetry+command shape the
// renderer's `Recording` facade (`@src/record`) + the title-bar RecordButton
// read. Spread the two helpers into a contract's `telemetry` / `commands` so a
// new app opts in with one line each instead of re-declaring the shape.

/** One recorded stream's live UI counters — the value type of
 *  `recordingStreams`. `published = frames + dropped` (pinned invariant); the
 *  drop split rides `droppedQueue + droppedRing + droppedUpstream == dropped`, optional so a
 *  contract that omits it still assigns cleanly (RecordButton reads `?? 0`). */
export type RecordingStreamInfo = {
  frames: number;
  dropped: number;
  droppedQueue?: number;
  droppedRing?: number;
  droppedUpstream?: number;
  fps: number;
  bytes: number;
};

/** Telemetry fields a recording-capable app publishes. Spread into a contract's
 *  `telemetry`: `telemetry: { ...recordingTelemetry(), ...myFields }`. */
export function recordingTelemetry(): {
  recording_active: boolean;
  recordingStreams: Record<string, RecordingStreamInfo>;
} {
  return {
    recording_active: false as boolean,
    recordingStreams: {} as Record<string, RecordingStreamInfo>,
  };
}

/** Commands a recording-capable app exposes. Spread into a contract's
 *  `commands`: `commands: { ...recordingCommands(), ...myCommands }`. */
export function recordingCommands(): {
  startRecording: Command<{ path: string }, boolean>;
  stopRecording: Command<void, void>;
} {
  return {
    /** Start writing the app's default recordable streams to disk at `path`. */
    startRecording: cmd<{ path: string }, boolean>(),
    /** Stop the active recording (finalize → auto-open viewer). */
    stopRecording: cmd(),
  };
}

// --- capture mixin -----------------------------------------------------------
// Every triple-holding app gets capture: this additive helper produces the
// `captureShot`/`getCapturePreview`/`saveCapture`/`discardCapture` command shape
// + the `captureBusy`/`capture_meta` telemetry the renderer's `Capture` facade
// (`@src/capture`) + the shared `CapturePreview` window read. Spread the two
// helpers into a contract's `telemetry`/`commands` so a new app opts in with one
// line each.
//
// NAMING: the mixin uses `captureShot`/`getCapturePreview` — collision-free
// with app-local commands (calibrate-intrinsic already has a `capture` for
// calibration records).

/** Telemetry fields a capture-capable app publishes. Spread into a contract's
 *  `telemetry`: `telemetry: { ...captureTelemetry(), ...myFields }`. */
export function captureTelemetry(): {
  captureBusy: boolean;
  capture_meta: Record<string, Serializable>;
} {
  return {
    // A shot is draining/stacking in the capture worker (Save stays disabled).
    captureBusy: false as boolean,
    // Per-resource metadata (name -> meta object, or an array for a raster
    // capture) — the capture NODE's manifest, republished after each shot. The
    // renderer reads this for the resource list; image data is PULLED per
    // resource via `getCapturePreview`, never streamed on a channel.
    capture_meta: {} as Record<string, Serializable>,
  };
}

/** Commands a capture-capable app exposes. Spread into a contract's `commands`:
 *  `commands: { ...captureCommands(), ...myCommands }`. */
export function captureCommands(): {
  quickCapture: Command<{ path: string; preview?: PreviewCapture }, string>;
  captureShot: Command<{ tag?: number }, void>;
  getCapturePreview: Command<{ resource: string; index?: number }, FramePayload | null>;
  saveCapture: Command<{ path: string; format: string }, void>;
  discardCapture: Command<void, void>;
} {
  return {
    /** Run ONE capture shot: stacks the raw L/R foveae + slices the center in
     *  the capture worker, holding the full-depth resources. `tag` present ⇒ a
     *  raster shot accumulating an indexed resource; absent/0 ⇒ a fresh
     *  accumulation. Refused while a recording is active. */
    quickCapture: cmd<{ path: string; preview?: PreviewCapture }, string>(),
    captureShot: cmd<{ tag?: number }>(),
    /** Pull one held capture resource downconverted to 8-bit BGRA —
     *  `index` selects an entry of a raster resource (default: the latest). */
    getCapturePreview: cmd<{ resource: string; index?: number }, FramePayload | null>(),
    /** Persist the pending capture to disk and clear it. */
    saveCapture: cmd<{ path: string; format: string }>(),
    /** Discard the pending capture without saving. */
    discardCapture: cmd(),
  };
}

/** A structured timing measurement — boot phases, per-activation
 *  camera/calibration work, controller connect. Mirrors
 *  `orchestrator/diagnostics.ts`'s `Span`; duplicated here (not imported)
 *  since `contracts.ts` is the renderer-safe boundary and `diagnostics.ts`
 *  is orchestrator-only. */
export type Span = { name: string; ms: number; meta?: Record<string, unknown>; t: number };

/** One workload counter reading. Mirrors `orchestrator/metering.ts`'s snapshot
 *  shapes; duplicated here (not imported) for the same reason as `Span` —
 *  `contracts.ts` is the renderer-safe boundary and `metering.ts` is
 *  orchestrator-only. */
// `maxIntervalMs` = largest gap (ms) between consecutive events over the
// trailing window (mirrors `stats.WorkloadStreamStat`/`metering.ts`). Optional
// so snapshots that omit it still fit; the profiler reads it typed, not `as any`.
export type WorkloadCounterSnapshot = {
  count: number;
  ratePerSec: number;
  maxIntervalMs?: number;
};

export type { WorkloadSnapshot };

/** One `system.perfSnapshot` document — the artifact the zero-copy decision
 *  and regression checks consume. */
export type PerfSnapshot = {
  timestamp: string; // ISO 8601
  orchestrator: {
    loopLag: Stat;
  };
  /** Per-topic frame counters/timing, summed across every connected channel. */
  frames: Record<string, FrameTopicStats>;
  /** Control messages per topic, summed across every connected channel. */
  control?: ControlStats;
  /** Per-name workload meters (native tracker/pipe thread probes, recorder
   *  workers). */
  workloads: Record<string, WorkloadSnapshot>;
  storeHub: { writes: number; updates: number; clears: number };
  /** Cameras this process opened, and how many reported another serial than the bus lists. */
  cameraSerials?: { opened: number; differed: number };
  /** Ring-buffer snapshot of recent boot/activation/connect timings. */
  spans: Span[];
  /** The live stream node graph, folded into this 1 Hz poll. Optional so
   *  snapshot documents without it stay valid. */
  graph?: GraphTopology;
  /** Clock-calibration health: per subject clock,
   *  offset/jitter (ns, stringified bigint) + sample count + method. Optional
   *  so pre-clock snapshots stay valid. */
  clocks?: Record<
    string,
    { offsetNs: string; jitterNs: string; samples: number; method: string }
  >;
};

/**
 * The always-on session. Owns process-wide concerns and is the smoke test that
 * `core` loads and runs inside the orchestrator process.
 */
export const system = defineContract({
  state: {},
  telemetry: {
    cameraCount: 0,
    // Event-loop lag probe — the "own libuv loop" metric.
    // Always-on, ≤ 1 Hz publish rate per the perf-substrate constraints.
    loopLag: { mean: 0, max: 0 } as Stat,
  },
  frames: [] as const,
  commands: {
    listCameras: cmd<void, CameraInfo[]>(),
    /**
     * Force-release every camera the orchestrator holds and resolve once the
     * native handles are closed. Non-migrated renderer modules call this before
     * opening cameras directly, so the orchestrator hands back the per-process
     * exclusive device claim (see camera registry).
     */
    releaseCameras: cmd<void, void>(),
    /** One-shot aggregated perf document — see `PerfSnapshot`. */
    perfSnapshot: cmd<void, PerfSnapshot>(),
  },
});

export type SystemContract = typeof system;

/** Why the controller last disarmed on its own; "none" while armed or after a
 *  host-commanded disable. */
export type ControllerDisarm = "none" | "host" | "lease" | "crash" | "watchdog" | "fault" | "unknown";

/** The profile the last enable was granted and the grant rule's verdict. */
export type ControllerGrant = {
  profile: "baseline" | "lifted" | "unknown";
  grant:
    | "granted"
    | "notRequested"
    | "noMirrorRecord"
    | "noBind"
    | "bindMismatch"
    | "storeIgnored"
    | "unsupported"
    | "mirrorModel"
    | "unknown";
};

/** One lane of the motion stream, sampled with the serial probe. */
export type MotionLaneStat = {
  state: "idle" | "streaming" | "restarting" | "disabled" | "faulted";
  depthUs: number;
  /** Lowest buffer depth since the previous sample; null when idle. */
  minDepthUs: number | null;
  owner: string | null;
  /** How the scan it flies is sent; null for other motion. */
  laps: "streamed" | "repeated" | "too long" | null;
  /** The mirror limit that shortens, loosens or shrinks its scan; null while none does. */
  limit: ScanLimit | null;
};

/** The motion thread's health, sampled with the serial probe; null while no
 *  controller is connected. */
export type MotionStat = {
  lanes: [MotionLaneStat, MotionLaneStat];
  /** Controller clock model: scatter of its samples and the most it can be off (µs), and drift (ppm). */
  clock: { residualUs: number; errorUs: number; driftPpm: number; samples: number };
  replans: number;
  underruns: number;
  /** Triggers the controller took whose exposure record never came. */
  unrecorded: number;
  faults: number;
  planningMaxUs: number;
  leadUs: number;
  calibrationId: string;
  /** Late splices the stream retried with a raised lead. */
  lateRetries: number;
  /** Faults the stream reported, and the name of the last one the planner
   *  reported or the controller refused a plan with (a PlannerFault for a plan
   *  fault, a refusal's reason, else the fault kind). */
  plannerFaults: number;
  lastPlannerFault: string | null;
  /** Controller loop maxima since the previous sample. `envelopePeak` is the
   *  peak modelled guard envelope use per lane [L, R], 1 at the envelope (0 in
   *  the baseline profile); tick busy is interrupt entry to exit, playback
   *  entry to the end of the DAC write and guard step; null before the first
   *  controller state. */
  controller: {
    maxLoopGapUs: number;
    tickJitterUs: number;
    maxLateWriteUs: number;
    envelopePeak: [number, number];
    maxTickBusyUs: number | null;
    maxTickPlaybackUs: number | null;
  };
};

/** A subject of controller calibration: a camera role or the whole rig. */
export type CalibrationSubject = "L" | "R" | "C" | "rig";

/** Validity of the calibration stored on the controller for the open
 *  cameras: one state, with the failing or reassigned role and the reason. */
export type ControllerCalibrationState = {
  state: "unknown" | "valid" | "reassigned" | "invalid";
  role: CalibrationSubject | null;
  reason: string | null;
};

/** One record of the controller's store manifest. */
export type StoredRecordInfo = {
  index: number;
  /** mirror, steering, camera, rig, binding; a number for a kind this host
   *  does not know. */
  kind: string | number;
  subject: CalibrationSubject | number;
  schema: number;
  /** 32 hex digits. */
  id: string;
  /** Bound camera serial; 0 for rig records. */
  cameraSerial: number;
  status: "ok" | "badCrc" | "unknownSchema" | "badLength" | "unknown";
  /** Named by the binding record. */
  bound: boolean;
  /** The host holds a copy it can restore. */
  hostCopy: boolean;
  /** A local calibration record with the same ID exists (raw data backs it). */
  local: boolean;
};

/** The binding record against the cameras sent with the last BIND. */
export type ControllerBinding = {
  revision: number;
  /** Bit per role L, R, C. */
  reassigned: number;
  roles: {
    role: "L" | "R" | "C";
    /** Serial in the binding record. */
    bound: number | null;
    /** Serial of the open camera. */
    open: number | null;
    result: "match" | "mismatch" | "absent" | "unknown" | null;
    reassigned: boolean;
  }[];
};

export type ControllerStoreInfo = {
  revision: number;
  digest: number;
  safeMode: boolean;
  storeIgnored: boolean;
  /** Records waiting for the drivers to be disabled before they are written. */
  pending: number;
  records: StoredRecordInfo[];
};

/** A stored record decoded, for display. Payload fields follow
 *  lib/Protocol/Calibration.h in snake case; binding record IDs are hex
 *  strings, null for an empty slot. */
export type StoredRecordDetail = StoredRecordInfo & { payload: Record<string, unknown> | null };

/**
 * MEMS mirror controller (serial). A global singleton: the orchestrator owns
 * the device; renderers connect and enable through commands and read status
 * through telemetry. Idle until `connect`.
 */
export const controller = defineContract({
  state: { vendorId: "16c0", productId: "0483" },
  telemetry: {
    connected: false as boolean,
    pending: false as boolean,
    /** The drivers may be energized: from the moment ENABLE is sent until a
     *  DISABLE is acknowledged. */
    enabled: false as boolean,
    /** ENABLE waits up to 0.5 s until the controller takes one again. */
    enabling: false as boolean,
    /** Reason of the last autonomous disarm. */
    disarm: "none" as ControllerDisarm,
    /** The controller refuses ENABLE until reset (crash or repeated watchdog). */
    safeMode: false as boolean,
    firmware: "" as string,
    /** Bias in volts. */
    bias: 0,
    /** Largest differential drive voltage per axis (volts, ±); the envelope of
     *  every voltage view. Null until the session publishes it. */
    differentialVolts: null as number | null,
    grant: { profile: "baseline", grant: "notRequested" } as ControllerGrant,
    /** What an app asked for while the output was already on with the granted profile. */
    missedProfile: null as "baseline" | "lifted" | null,
    serialRate: {
      txBytesPerSec: 0,
      rxBytesPerSec: 0,
      txPacketsPerSec: 0,
      rxPacketsPerSec: 0,
    },
    serialPressure: {
      outqBytes: 0,
      outqHighWater: 0,
      outqSupported: true as boolean,
      txSoftFail: 0,
      /** Written, and waiting for the port to take it. */
      txQueuedBytes: 0,
      /** Packets that failed their checksum, and state or fault pushes older
       *  than one already taken, since the connection opened. */
      rxCorrupted: 0,
      stalePushes: 0,
      ackRttMs: { p50: 0, p95: 0, max: 0, count: 0, baselineP50: 0 },
    },
    motion: null as MotionStat | null,
    calibration: { state: "unknown", role: null, reason: null } as ControllerCalibrationState,
    binding: null as ControllerBinding | null,
    store: null as ControllerStoreInfo | null,
  },
  frames: [] as const,
  commands: {
    connect: cmd<void, boolean>(),
    disconnect: cmd(),
    /** Allow the mirror drivers to energize; they switch on while a motion
     *  lease holds them, requesting the lifted profile. */
    enable: cmd(),
    /** Disable the mirror drivers and keep them off until `enable`. Rejects
     *  when the controller does not acknowledge the disable. */
    disable: cmd(),
    /** Volts; only while disabled. Returns the applied volts. */
    setBias: cmd<number, number>(),
    /** Re-read the store and BIND the open cameras again. */
    refreshStore: cmd(),
    /** One stored record decoded; null for an unknown ID. */
    readRecord: cmd<string, StoredRecordDetail | null>(),
    /** Bind `serial` as the camera of `role`, keeping the stored record IDs.
     *  Only while disabled. */
    reassignCamera: cmd<{ role: "L" | "R" | "C"; serial: string }, void>(),
    /** Write back the newest host copy of the binding and the records it
     *  names. Only while disabled. */
    restoreStore: cmd(),
    /** Erase the controller's store. Only while disabled. */
    formatStore: cmd(),
  },
});

export type ControllerContract = typeof controller;

// The viewer window doesn't talk to the orchestrator at all — there is no
// viewer session contract; playback lives in the window's own worker
// (`src/viewer/worker.ts`, protocol in `src/viewer/protocol.ts`).
