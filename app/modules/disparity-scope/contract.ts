// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Typed boundary for the disparity-scope session — the source of truth shared by
// the renderer and the orchestrator. Only serializable data crosses: display
// Mats ride the `frames` transport, their `{rect, score}` rides telemetry.
// Behavior spec: docs/spec/application/disparity-scope.md.

import { cmd, defineContract } from "@lib/orchestrator/protocol";
import type { Point2d, Rect } from "core/Geometry";
import { captureCommands, captureTelemetry, recordingCommands, recordingTelemetry } from "@lib/orchestrator/contracts";
import {
  pidOverrideCmd,
  pidOverrideState,
} from "@lib/orchestrator/pid-override-contract";
import {
  DEFAULT_VERGENCE_TUNING,
  GAINS,
  type Gains,
  SHIFT_LIMIT_DEG,
  VERGE_MIN_DISTANCE_MM,
  VSHIFT_LIMIT_DEG,
  type VergenceTuning,
} from "@lib/vergence/tuning";
import type { VergenceLock } from "@lib/vergence/lock";
import type { VergenceResult } from "core/Tracker";
import type { MatchInfo } from "@lib/vergence/match-loop";
import type { TriggerTelemetry } from "@lib/trigger-sync";
import type { StatusView } from "@lib/motion-status";

export type TrackerType = "hybrid" | "kcf";

const ZERO: Point2d = { x: 0, y: 0 };

/** All control tuning. The gains
 *  + match knobs are the SHARED vergence surface (@lib/vergence/tuning
 *  — identical in every app running the loop); `timeout` is this app's own. */
export type Tuning = VergenceTuning & {
  /** Convergence window (ms); 0 = no timeout (iterate forever, slider max);
   *  -1 = auto-vergence DISABLED entirely (slider min — manual control only). */
  timeout: number;
};

export { VERGE_MIN_DISTANCE_MM, SHIFT_LIMIT_DEG, VSHIFT_LIMIT_DEG };

export const DEFAULT_TUNING: Tuning = {
  ...DEFAULT_VERGENCE_TUNING,
  timeout: 2000,
};

/** The tuning in force for what was asked: shares as the law takes them, a strip that holds its tile. */
function inForce(t: Tuning): Tuning {
  const shares = Object.fromEntries(GAINS.map(({ key, range }) => [key, within(t[key], ...range)])) as Gains;
  return {
    ...t, ...shares,
    scale: within(t.scale, 0, 1),
    min_score: within(t.min_score, -1, 1),
    expand_x: Math.max(t.expand_x, 1),
    expand_y: Math.max(t.expand_y, 1),
    timeout: t.timeout < 0 ? -1 : t.timeout,
  };
}
const within = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

/** Where the loop stood when the last window went. */
export type Stood = {
  dof: PidReadout;
  /** The Verge the operator wrote last, null after a reset. */
  verge: number | null;
  /** Since the loop last got nearer (spec §freeze-window); null: corrections were on hold. */
  idleMs: number | null;
};

/** Current value of each constrained DOF — readout +
 *  the payload shape for `setPid`'s manual nudge. */
export type PidReadout = { verge: number; panX: number; panY: number; v_shift: number };

export const disparity = defineContract({
  hardware: true,
  state: {
    /** Leased camera serials per role — raw center preview binds to the
     *  `camera:<serial>` pipe via `usePipeView`. Set on acquire. */
    serials: {} as Partial<Record<"L" | "C" | "R", string>>,
    /** Target center within the wide frame (pixels). The first open aims it at
     *  the centre of the frame; zero until the frame size is known. */
    target: ZERO,
    /** This process has aimed the scope: a reloaded window keeps the target. */
    aimed: false as boolean,
    /** A reloaded window goes on from there; written when a window goes. */
    stood: { dof: { verge: 0, panX: 0, panY: 0, v_shift: 0 }, verge: null, idleMs: 0 } as Stood,
    /** Physical stereo baseline (mm), resolved SERVER-SIDE at activate (spec
     *  §magnification). 200 here is only the pre-activate placeholder
     *  the verge-limit slider reads back; not live. */
    baseline: 200,
    /** Nominal FOV(wide) / FOV(fovea) — drives the sliced-view crop, and is the
     *  match magnification FALLBACK only (spec §magnification). */
    zoom: 9.0,
    /** The center tile's picture. The window reads its pipes; the rest stay parked. */
    view: "sliced" as "sliced" | "disparity" | "anaglyph" | "sgbm",
    tuning: DEFAULT_TUNING,
    tracker_enabled: false as boolean,
    /** Which auto-follow tracker engine runs — hot-swappable mid-session (spec
     *  §tracker). Session-local, not persisted. */
    tracker_type: "hybrid" as TrackerType,
    /** Tracker template size (px) — the arm ROI; applied on the next (re-)arm. */
    kernel: { w: 64, h: 64 },
    /** Trigger-sync capture INTENT (spec §trigger-sync): the user asks for
     *  hardware-triggered L/R pairs; the intent latches and the session
     *  engages when preconditions permit (enabled controller + motion lease +
     *  leased triple), surfacing `trigger_blocked` while it waits. */
    trigger_sync: false as boolean,
    /** PID-node OVERRIDE slot (the DOF state) — server-authoritative `{engaged, value}`, driven
     *  ONLY by the generic `pidOverride` command (pointer drags ride the tracker
     *  override instead; spec §drag). Kept for the `usePidOverride` proxy. */
    pidOverride: pidOverrideState<PidReadout>(),
  },
  normalise: (next) => ({ ...next, tuning: inForce(next.tuning) }),
  telemetry: {
    /** Calibrated triple leased + conversions loaded (see manual-control's own
     *  `ready`). */
    ready: false as boolean,
    status: "initializing" as string,
    /** Null while the loop has nothing to say: no calibration, no pair yet. */
    vergence_lock: null as VergenceLock | null,
    /** The target looks the same in more than one place: the loop follows the nearest. */
    vergence_repeating: false as boolean,
    /** Each eye's place and turn, and how many pictures and matches it brought. */
    vergence_eyes: null as VergenceResult["eyes"] | null,
    /** Wide (center) frame size (renderer clamps overlays to it). */
    size: { width: 0, height: 0 },
    /** The planner's modelled mirror volts per eye. */
    volt: { L: ZERO, R: ZERO } as { L: Point2d; R: Point2d },
    /** Horizontal toe-in angle (rad) from the realized poses. */
    vergence: 0,
    /** Distance the realized vergence triangulates to (m; Infinity = parallel). */
    realized_distance: 0,
    /** Distance the verge PID is aiming for (m). */
    commanded_distance: 0,
    /** Per-eye projection of the current pose into wide-frame pixels. */
    L_PX: ZERO,
    R_PX: ZERO,
    match_left: null as MatchInfo | null,
    match_right: null as MatchInfo | null,
    match_center: null as { rect: Rect } | null,
    /** Calibration-MEASURED fovea↔wide magnification, or null when unmeasured —
     *  drives the match only in Auto (spec §magnification). Constant per activation. */
    match_magnification: null as number | null,
    /** The leased triple's stored optical zoom override (>0), or null — the
     *  middle tier of the resolution order (spec §magnification). The UI shows "Auto
     *  N× (triple override)". Constant per activation. */
    zoom_override: null as number | null,
    tracker_bbox: null as Rect | null,
    /** The auto-follow gate hit the lost-latch and released while the toggle
     *  stays on — the drawer Status reads "lost" (spec §tracker). Cleared on (re-)arm. */
    tracker_lost: false as boolean,
    /** Why no tracker runs; the target then follows the pointer only. */
    tracker_fault: null as string | null,
    /** True while a pointer drag pins the target (session-local; spec §drag).
     *  Drives the UI override badge (not the PID slot). */
    overridden: false as boolean,
    /** Live PID integrator values (debug readout). */
    pids: { verge: 0, panX: 0, panY: 0, v_shift: 0 } as PidReadout,
    /** The manual-hold latch is set (status "held") — via a Vergence Angles
     *  slider write OR the pause button. Transition-published; drives the
     *  pause/play toggle (spec §freeze-window). */
    vergence_paused: false as boolean,
    /** Trigger-sync readout — non-null exactly while ENGAGED (spec
     *  §trigger-sync); published at the volt-telemetry throttle. */
    trigger: null as TriggerTelemetry | null,
    /** Human-readable reason trigger-sync engagement is WAITING (intent on,
     *  preconditions unmet, or the last engage attempt failed); null when
     *  engaged or when `trigger_sync` is off. */
    trigger_blocked: null as string | null,
    /** The latest planner fault or refused lease call, held briefly. */
    fault: null as StatusView | null,
    ...captureTelemetry(),
    ...recordingTelemetry(),
  },
  // Only the per-side correlation HEATMAPS remain session frames; every other
  // view is a pipe now (spec §topology). Their `{rect, score}` rides telemetry.
  frames: ["match_left", "match_right"] as const,
  commands: {
    /** Pointer interaction on the wide view, in wide-frame pixels. */
    pointer:
      cmd<{ p: Point2d; buttons: number; phase: "down" | "move" | "up" }>(),
    /** Restore all tuning params to {@link DEFAULT_TUNING}. */
    resetTuning: cmd(),
    /** Clear the PID integrators so the foveas re-converge fresh. */
    reset_vergence: cmd(),
    /** Manually nudge one PID's integrator (debug slider). */
    setPid: cmd<{ dof: keyof PidReadout; value: number }>(),
    /** `true` = PAUSE auto-vergence: latch the manual hold (the slider-write
     *  takeover without a value change) — corrections freeze, a live tracker
     *  keeps following. `false` = resume (clears the latch; the Timeout
     *  slider's -1 sentinel still governs independently). */
    pauseVergence: cmd<boolean>(),
    /** Engage/update/release the vergence PID node's output override. `{value}`
     *  pins the output; `{release:true}` resumes control (seeded continuous).
     *  Programmatic path only — pointer drags ride the tracker override (spec §drag). */
    pidOverride: pidOverrideCmd<PidReadout>(),
    ...captureCommands(),
    ...recordingCommands(),
  },
});

export type DisparityContract = typeof disparity;
