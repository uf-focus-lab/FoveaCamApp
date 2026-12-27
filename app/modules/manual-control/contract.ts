// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Typed boundary for the manual-control session — a calibrated L/C/R triple
// steering the mirrors through the motion node with NO tracker; also owns capture + recording
// (the raw camera access lives here). Behavior spec: docs/spec/application/manual-control.md.

import { cmd, defineContract, type FramePayload } from "@lib/orchestrator/protocol";
import type { Point2d, Size } from "core/Geometry";
import type { Pos } from "@lib/eyes";
import { captureCommands, captureTelemetry } from "@lib/orchestrator/contracts";
import type { TriggerTelemetry } from "@lib/trigger-sync";
import { DEFAULT_BASELINE_MM } from "@lib/calibration-data";
import type { EyeRefusals } from "@lib/mirror-refusal";
import type { StatusView } from "@lib/motion-status";
import type { Shortfall } from "./split";

/** Where to steer. Pixel mode needs server-side `undistort`; angle mode is
 *  radians the renderer computes locally, with optional distance/shift overrides. */
export type SteerTarget =
  | { mode: "pixel"; value: Point2d }
  | {
      mode: "angle";
      value: Point2d;
      distance_mm?: number;
      shift_deg?: number;
    };

/** Where the mirrors look, in radians; null leaves the distance or the shift to its slider. */
export type Aim = { angle: Point2d; distance_mm: number | null; shift_deg: number | null };

/** A batch of angle-mode targets to resolve to volts without steering (the
 *  set-points list preview trace) — same shape as `SteerTarget`'s angle
 *  variant minus the tag. */
export type VoltPreviewQuery = {
  value: Point2d;
  distance_mm?: number;
  shift_deg?: number;
};

export type VoltPair = { l: Pos; r: Pos };

/** Per-eye volt override; null: the eye follows the unified target. */
export type SplitVolts = { l: Pos | null; r: Pos | null };

export const manualControl = defineContract({
  hardware: true,
  state: {
    /** Leased camera serials per role — raw center preview binds to the
     *  `camera:<serial>` pipe via `usePipeView`. Set on acquire. */
    serials: {} as Partial<Record<"L" | "C" | "R", string>>,
    /** The advertised `undistort:<serial>` pipe id while active —
     *  null when unadvertised (no calibration); renderer falls back to the raw
     *  `camera:<serial>` pipe. */
    undistortPipe: null as string | null,
    /** The last steer, which a reloaded window goes on from (spec §targeting). */
    aim: { angle: { x: 0, y: 0 }, distance_mm: null, shift_deg: null } as Aim,
    /** The volts an eye's pad pinned it to, until the next steer; they outlive a reload (spec §split). */
    pins: { l: null, r: null } as SplitVolts,
    // Actuation parameters (renderer resolves and pushes concrete values).
    verge: 0, // verge slider (0 → ∞ distance)
    shift: 0, // vertical shift (deg)
    // Display parameters.
    zoom: 9, // fovea (sliced center) magnification
    /** The center tile's picture (spec §views). The window reads its pipes; the rest stay parked. */
    view: "sliced" as "sliced" | "disparity" | "anaglyph" | "sgbm",
    /** Trigger-sync capture INTENT (spec §trigger-sync): the user asks for
     *  hardware-triggered L/R pairs exposed once the mirrors settle; the intent
     *  latches and the session engages when preconditions permit (controller
     *  enabled + mirror calibration loaded + leased triple), surfacing
     *  `trigger_blocked` while it waits. No pairing/staleness here. */
    trigger_sync: false as boolean,
    // Capture parameters.
    cap_stack: 5, // frames averaged per capture
    // Remote (projector) display parameters — renderer-only concerns, but
    // authoritative here like everything else so multiple windows agree.
    remote_content: "NONE" as "NONE" | "L+R" | "checker",
    checker_corners: 10,
    checker_size_mm: 10,
  },
  telemetry: {
    /** Refused mirror target per eye, until the next accepted follow. */
    refused: { L: null, R: null } as EyeRefusals,
    /** How far each eye stops short of its target at the edge of its range, rad; null: it reaches it, or was not sent there. */
    short: { L: null, R: null } as Shortfall,
    /** `halted` while the output is off, else a refused trigger-sync exposure, until one is accepted. */
    motion_status: null as StatusView | null,
    ready: false as boolean, // open with its cameras
    /** The rig's stereo baseline (mm), resolved from the triple at activation. */
    baseline: DEFAULT_BASELINE_MM,
    size: { width: 0, height: 0 } as Size, // center frame size (renderer clamps)
    target: { x: 0, y: 0 } as Point2d, // current steered target (center px)
    target_angle: { x: 0, y: 0 } as Point2d, // ...and in radians (angular)
    /** Modelled mirror volts per eye. */
    volt: { L: { x: 0, y: 0 }, R: { x: 0, y: 0 } } as { L: Pos; R: Pos },
    // Per-eye projection of the mirror pose into wide-frame px ({0,0}
    // uncalibrated) — the fovea-footprint boxes, which separate while split.
    L_PX: { x: 0, y: 0 } as Point2d,
    R_PX: { x: 0, y: 0 } as Point2d,
    // Which eyes are steered independently (spec §split). Both false = unified.
    split: { l: false, r: false } as { l: boolean; r: boolean },
    /** Trigger-sync readout — non-null exactly while ENGAGED (spec
     *  §trigger-sync); published at the volt-telemetry throttle. */
    trigger: null as TriggerTelemetry | null,
    /** Human-readable reason trigger-sync engagement is WAITING (intent on,
     *  preconditions unmet, or the last engage attempt failed); null when
     *  engaged or when `trigger_sync` is off. */
    trigger_blocked: null as string | null,
    // Capture manifest telemetry (spec §capture); image data pulled via getCapturePreview.
    ...captureTelemetry(),
    // Recording.
    recording_active: false as boolean,
    recordingStreams: {} as Record<
      string,
      { frames: number; dropped: number; fps: number; bytes: number }
    >,
  },
  // Views bind pipes; capture previews are PULLED via `getCapturePreview` (spec §views, §capture).
  frames: [] as const,
  commands: {
    /** Steer the target (pixel drag or a set-point's angle); any steer REUNIFIES
     *  the split (spec §targeting). */
    steer: cmd<SteerTarget>(),
    /** Pin ONE eye to a directly-chosen volt (a PosView drag), the other eye
     *  unified; cleared by any `steer` (spec §split). */
    splitEye: cmd<{ side: "l" | "r"; volt: Pos }>(),
    /** Resolve set-point angles to volts for the trace overlay — no state change. */
    previewVolts: cmd<VoltPreviewQuery[], VoltPair[]>(),
    // Shared capture mixin: `captureShot`/`getCapturePreview`/`saveCapture`/`discardCapture`.
    ...captureCommands(),
    /** Start writing raw L/C/R streams to disk at `path`. */
    startRecording: cmd<{ path: string }, boolean>(),
    /** Stop the active recording. */
    stopRecording: cmd(),
  },
});

export type ManualControlContract = typeof manualControl;
