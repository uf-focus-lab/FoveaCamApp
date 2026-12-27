// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Typed boundary for the split-tracking session — TWO INDEPENDENT single-eye
// visual servos. The user drops one target on the LEFT fovea view and one on
// the RIGHT; a switchable object tracker (hybrid / kcf) follows each with a
// configurable tile, and each mirror INDEPENDENTLY steers to keep its target at
// the fovea frame CENTER. No stereo/vergence coupling — the two sides never
// touch each other's state. Views are capturable and recordable.
// Behavior spec: docs/spec/application/split-tracking.md. Tracker + servo behavior is
// unverified on hardware until a rig pass.

import type { StatusView } from "@lib/motion-status";
import { cmd, defineContract } from "@lib/orchestrator/protocol";
import type { Point2d, Rect, Size } from "core/Geometry";
import type { Pos } from "@lib/eyes";
import {
  captureCommands,
  captureTelemetry,
  recordingCommands,
  recordingTelemetry,
} from "@lib/orchestrator/contracts";
// Single source of truth for the shared eye/tile/gain shapes + the safe gain
// default — the pure tracking module (never redefine them here; the session
// and the renderer both import from the same place).
import { DEFAULT_GAINS, SMALLEST_TILE, type PidGains, type TileSize } from "./tracking";
import type { Eye } from "@lib/eyes";
import type { EyeRefusals } from "@lib/mirror-refusal";

export type ServoTelemetry = {
  used: number;
  skipped: number;
  /** Exposure to tracker result arrival. */
  latencyMs: number | null;
  errorPx: Point2d | null;
  correctionRad: Pos | null;
};

export function emptyServoStats(): ServoTelemetry {
  return { used: 0, skipped: 0, latencyMs: null, errorPx: null, correctionRad: null };
}

// Re-export the shared shapes so the renderer imports one boundary.
export type { PidGains, TileSize } from "./tracking";
export type { Eye } from "@lib/eyes";

/** Where an eye stands: at the volts of its pad, or at the angle its servo left it; null: at the centre. */
export type EyeTarget = { volts: Pos } | { angles: Pos } | null;

export const splitTracking = defineContract({
  hardware: true,
  state: {
    /** Leased camera serials per role — the fovea views bind each eye's
     *  undistort-or-convert pipe via `usePipeView`. Set on acquire. */
    serials: {} as Partial<Record<"L" | "C" | "R", string>>,
    /** Advertised per-eye undistort pipe id, else null (convert fallback). The
     *  renderer binds `undistort[eye] ?? convert(serials[eye])`. Set on acquire. */
    undistort: { L: null, R: null } as Record<Eye, string | null>,
    /** Which object-tracker engine both eyes run — hot-swappable mid-session
     *  (disparity-scope idiom; drawer switch). Session-local, not persisted. */
    tracker_type: "hybrid" as "hybrid" | "kcf",
    /** Tracker template ROI + view annotation (drawer-configurable px). Applied
     *  on the next (re-)arm of each armed side. */
    tile: { w: 512, h: 512 } as TileSize,
    /** Shared per-eye visual-servo PID gains (drawer-tunable). Applied live to
     *  both eyes' servos. Default from the pure module so the two never drift. */
    gains: { ...DEFAULT_GAINS } as PidGains,
    /** Where each eye stands while no servo moves it; it outlives a reload (spec §tracking). */
    targets: { L: null, R: null } as Record<Eye, EyeTarget>,
  },
  normalise: (next) => ({
    ...next,
    tile: { w: Math.max(next.tile.w, SMALLEST_TILE), h: Math.max(next.tile.h, SMALLEST_TILE) },
    gains: { kp: Math.max(next.gains.kp, 0), ki: Math.max(next.gains.ki, 0), kd: Math.max(next.gains.kd, 0) },
  }),
  telemetry: {
    /** Refused mirror target per eye, until the next accepted follow. */
    refused: { L: null, R: null } as EyeRefusals,
    /** Triple leased + trackers/servos wired. */
    ready: false as boolean,
    /** Per-eye tracked frame size (px) — the renderer clamps overlays + reads
     *  the frame center the servo drives toward. */
    size: { L: { width: 0, height: 0 }, R: { width: 0, height: 0 } } as Record<Eye, Size>,
    /** Per-eye live tracker readout (center/bbox in fovea image px) for the
     *  overlays; null before the first result. */
    tracked: { L: null, R: null } as Record<
      Eye,
      { center: Point2d | null; bbox: Rect | null; found: boolean } | null
    >,
    /** Servo ENGAGED per eye (armed & not dragging & not lost). Transition-ish
     *  boolean the drawer status rows read. */
    tracking: { L: false, R: false } as Record<Eye, boolean>,
    /** Modelled mirror volts per eye. */
    volt: { L: { x: 0, y: 0 }, R: { x: 0, y: 0 } } as Record<Eye, Pos>,
    /** Per-eye servo counters: results stepped on, results skipped for no
     *  mirror pose at their exposure, and the last result's frame age, error
     *  and correction. */
    servo: { L: emptyServoStats(), R: emptyServoStats() } as Record<Eye, ServoTelemetry>,
    /** Why no tracker runs; the mirrors then take the pads only. */
    tracker_fault: null as string | null,
    /** Why actuation is blocked; the servos hold while set. */
    blocked: null as StatusView | null,
    // Recording + capture (capture-recorder-everywhere).
    ...captureTelemetry(),
    ...recordingTelemetry(),
  },
  // No session frames: the L/C/R views bind the camera pipes via `usePipeView`;
  // tracker overlays ride telemetry.
  frames: [] as const,
  commands: {
    /** Manual mirror steer (the PosView voltage-pad idiom, manual-control's
     *  `splitEye`): that eye follows the volts and its servo/tracker STOPS.
     *  No arm/seed here. */
    steerEye: cmd<{ eye: Eye; volt: Pos }, void>(),
    /** Drag END: reset the servo + arm the tracker on the FIXED center tile +
     *  engage the servo. The seed center is always the frame center. */
    armCenter: cmd<{ eye: Eye }, void>(),
    /** Hot-swap BOTH eyes' tracker engine (disparity-scope idiom). */
    setTrackerType: cmd<{ type: "hybrid" | "kcf" }, void>(),
    ...captureCommands(),
    ...recordingCommands(),
  },
});

export type SplitTrackingContract = typeof splitTracking;
