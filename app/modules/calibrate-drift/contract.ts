// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Typed boundary for the calibrate-drift session: measures and persists each
// fovea's pointing drift, in mirror angle, while a marker servo holds the eyes
// on their markers.

import { cmd, defineContract } from "@lib/orchestrator/protocol";
import {
  pidOverrideCmd,
  pidOverrideState,
} from "@lib/orchestrator/pid-override-contract";
import type { Point2d } from "core/Geometry";
import type { Pos } from "@lib/eyes";
import type { StatusView } from "@lib/motion-status";
import type { EyeDrifts } from "@lib/pointing-drift";
import { captureCommands, captureTelemetry, recordingCommands, recordingTelemetry } from "@lib/orchestrator/contracts";

/** Live per-camera detection overlay — a generic point list (the matched
 *  marker's 4 corners), same simplification as calibrate-intrinsic. */
export type DetectionView = { points: Point2d[] } | null;

export const calibrateDrift = defineContract({
  hardware: true,
  state: {
    targetId: { L: 1, C: 0, R: 2 },
    /** Per-eye servo override slots, in own angles (rad): a pad drag pins that
     *  eye's servo output at the dragged angle. */
    pidOverrideL: pidOverrideState<Pos>(),
    pidOverrideR: pidOverrideState<Pos>(),
    /** Leased camera serials per role — the renderer binds raw previews
     *  to the `camera:<serial>` pipe via `usePipeFrame`. Set on acquire. */
    serials: {} as Partial<Record<"L" | "C" | "R", string>>,
    /** The leased triple's config store path (`["triples", <hash>]`), or []
     *  pre-lease — the renderer opens this doc reactively to read the per-triple
     *  `baseline_mm` for LIVE marker spacing (`useTripleBaseline`). Set on
     *  acquire. */
    configPath: [] as string[],
    /** Fraction of each eye's angular marker offset the servo removes per
     *  detection; a change restarts the servo from the live pose. */
    servoGain: 0.5,
  },
  telemetry: {
    /** `halted` while the mirror output is off. */
    motion_status: null as StatusView | null,
    ready: false as boolean,
    detection: { L: null, C: null, R: null } as Record<"L" | "C" | "R", DetectionView>,
    /** Wide-camera angle the center tracker currently sees (drives the
     *  drift derivation and the servo's origin), or null with no target. */
    center_angle: null as Point2d | null,
    /** Live-derived drift (what "Update Drift" would write), per fovea. */
    derived: { L: null, R: null } as EyeDrifts,
    /** Modelled mirror pose per eye in raw own angles (rad, no drift); null
     *  before any plan. */
    mirror: null as { left: Pos; right: Pos } | null,
    /** Half the wide camera's angular field (rad), the pads' extent; null
     *  without a wide calibration. */
    field: null as number | null,
    /** Currently-saved drift (the triple config's `drift_l`/`drift_r`). */
    saved: { L: null, R: null } as EyeDrifts,
    // Recording.
    ...captureTelemetry(),
    ...recordingTelemetry(),
  },
  // No session frames: the raw L/C/R previews bind the `camera:<serial>` pipe
  // via `usePipeFrame`; marker overlays are drawn from the
  // `detection` telemetry, not frames.
  frames: [] as const,
  commands: {
    setTargetId: cmd<{ role: "L" | "C" | "R"; id: number }>(),
    /** Per-eye override slot drivers (reusable `pidOverride` fragment): `{ value }`
     *  pins that eye's output (engage/update), `{ release: true }` resumes control
     *  (the servo node's `seed` keeps it continuous). Driven by `usePidOverride`. */
    pidOverrideL: pidOverrideCmd<Pos>(),
    pidOverrideR: pidOverrideCmd<Pos>(),
    /** Commit the live-derived drift to the triple's persisted config. */
    updateDrift: cmd<{ role: "L" | "R" | "ALL" }>(),
    /** Clear a fovea's saved drift. */
    clearDrift: cmd<{ role: "L" | "R" | "ALL" }>(),
    // Recording: records the raw L/C/R sensor streams (advert-verbatim, the
    // OBVIOUS default set).
    ...captureCommands(),
    ...recordingCommands(),
  },
});

export type CalibrateDriftContract = typeof calibrateDrift;
