// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { cmd, defineContract } from "@lib/orchestrator/protocol";
import type { MirrorRecord } from "core/Motion";
import {
  lockedSteps, type AimPicture, type AxesPicture, type PatternPicture, type ScanCell, type StepId, type StepState,
  type VerifyPicture,
} from "./procedure";
import type { AxisChoice, AxisChoices, RecordComparison } from "./records";
import type { LadderAxis } from "./resonance";
import type { ControllerDisarm } from "@lib/orchestrator/contracts";
/** Why the controller cut the mirrors, by its disarm reason. */
export const CUT_CAUSE: Partial<Record<ControllerDisarm, string>> = {
  lease: "host stalled", watchdog: "its watchdog fired", crash: "it restarted", fault: "a driver fault",
};
/** The cut as the operator reads it. */
export const cutText = (reason: ControllerDisarm) => CUT_CAUSE[reason] ? "Controller cut the mirrors: " + CUT_CAUSE[reason] : "Mirror output is off";
import type { Block, ChannelFit, FlashObservation, LiveEye, LiveSettings, RingObservation, ToneFit, VoltagePair } from "./study";

/** An interface as the plain object type telemetry carries. */
type Plain<T> = T extends object ? { [K in keyof T]: Plain<T[K]> } : T;
export type Record2 = Plain<MirrorRecord>;

export type RigBlock = { code: "not_ready" | "no_controller" | "no_cameras"; message: string };

export type RigIdentity = {
  controllerSerial: string;
  cameraSerials: Record<LiveEye | "C", string>;
  firmware: string;
  /** The profile the controller granted for the run; null before the
   *  drivers are on. Measurement needs baseline. */
  profile: "baseline" | "lifted" | null;
};

/** A save: written, or deferred until the drivers are off; `before` is the
 *  controller's records it replaced, and `readBack` whether `stored` now
 *  holds what the controller returned after the write. */
export type Saved = { at: number; state: "saved" | "pending"; provisional: boolean;
  before: Partial<Record<LiveEye, Record2>> | null; readBack: boolean };
/** One eye's records: stored on the controller, measured by this run, and
 *  `refined`, what a save writes with every conflict kept (null when it
 *  changes nothing). `axes` places each axis's measured f₀ against the
 *  stored one. */
export type EyeRecords = { stored: Record2 | null; measured: Record2 | null; refined: Record2 | null; provisional: boolean;
  axes: RecordComparison | null };
/** Save the picked eyes; `choices` answers every conflicting axis. */
export type RingLevel = { label: string; round: number; eye: LiveEye; gainDb: number; exposureUs: number; arcs: number;
  peak: number | null; fullPx: number; measured: number; clipped: boolean };
export type SaveRequest = { eyes: LiveEye[]; provisional?: boolean };

export type DynamicsResult = {
  schema: "fovea.mirror-dynamics/v3";
  status: "draft" | "rejected";
  measured: string;
  rig: RigIdentity;
  settings: LiveSettings;
  /** The PWM frequency the pattern step measured and the scan used. */
  measuredHz: number;
  center: VoltagePair;
  blocks: Block[];
  tones: ToneFit[];
  channels: ChannelFit[];
  issues: string[];
  records: Partial<Record<LiveEye, EyeRecords>>;
  observations: { flashes: FlashObservation[]; rings: RingObservation[] };
};

export const BLOCK_FRAMES = 24;

export const calibrateDynamics = defineContract({
  hardware: true,
  state: {},
  telemetry: {
    /** The app is open. */
    ready: false as boolean,
    preparedAt: 0 as number,
    phase: "idle" as "idle" | "preparing" | "running" | "restoring" | "fault",
    /** Why a run on the rig cannot start, looked at while none runs; a simulated run does not ask. */
    blocked: { code: "not_ready", message: "Looking for the rig" } as RigBlock | null,
    /** Error that ended the run or the last step, verbatim. */
    message: "" as string,
    settings: null as LiveSettings | null,
    /** Settings of the last run, kept across window opens. */
    preferred: null as LiveSettings | null,
    rig: null as RigIdentity | null,
    /** Mirror records on the controller for the leased cameras. */
    stored: null as Partial<Record<LiveEye, Record2>> | null,
    steps: lockedSteps() as Record<StepId, StepState>,
    /** The step the run is on. */
    step: null as StepId | null,
    /** The current step is measuring. */
    busy: false as boolean,
    aim: null as AimPicture | null,
    pattern: null as PatternPicture | null,
    axes: null as AxesPicture | null,
    blocks: [] as Block[],
    cells: [] as ScanCell[],
    tones: [] as ToneFit[],
    result: null as DynamicsResult | null,
    verify: null as VerifyPicture | null,
    /** The last save: written, or deferred until the drivers are off. */
    saved: null as Saved | null,
    /** Largest |command| the planner reported for the running step, volts, against the aim limit. */
    command: null as { peakV: Record<LiveEye, number>; limitV: number; over: boolean } | null,
    /** Each ring levelling round: the gain and exposure it flew, its brightest ring and most full-scale pixels in a measured one. */
    ringLevels: [] as RingLevel[],
    /** The resonance ladder per eye and axis (Response study). */
    resonance: [] as LadderAxis[],
    /** The tone each streak thumbnail `res<eye><axis><slot>` shows: lowest, nearest the peak, highest. */
    resonanceThumbs: {} as Record<string, (number | null)[]>,
    /** The operator's Keep or Replace per conflicting axis of this result. */
    choices: {} as AxisChoices,
    /** The records the last Verify flew per eye: Save writes exactly these. */
    flown: null as Partial<Record<LiveEye, Record2>> | null,
    /** Event-loop utilization over the last second while running, %: the session's loop and each frame worker (L+wide, R). */
    threadLoad: null as { mainPct: number; workersPct: number[] } | null,
    /** Why the controller cut the mirrors, while its output stays off until the operator re-arms it. */
    cut: null as ControllerDisarm | null,
  },
  frames: ["aimL", "aimR", "aimC", "patternL", "patternR", "axesL", "axesR", "verifyL", "verifyR",
    ...Array.from({ length: BLOCK_FRAMES }, (_, i) => [`cell${i}L`, `cell${i}R`] as const).flat(),
    ...(["L", "R"] as const).flatMap(eye => (["x", "y"] as const).flatMap(axis => [0, 1, 2].map(slot => `res${eye}${axis}${slot}` as const)))] as const,
  commands: {
    /** Leases the rig and starts Aim. */
    prepare: cmd<LiveSettings>(),
    /** Keeps valid settings as the next session's start. */
    remember: cmd<LiveSettings>(),
    /** Runs the next step once the current one passed. */
    advance: cmd(),
    /** Runs the current step again. */
    retry: cmd(),
    /** Answers Keep or Replace for a conflicting axis; a change after Verify sends Verify back to pending. */
    choose: cmd<{ eye: LiveEye; axis: "x" | "y"; choice: AxisChoice }>(),
    /** Runs one scan cell again. */
    rerun: cmd<{ eye: LiveEye; block: number }>(),
    stop: cmd(),
    /** The operator switched the mirror output back on after a cut: the cut is over. */
    rearmed: cmd(),
    /** Writes the refined records of these eyes to the controller: after
     *  Verify passed, or after Fit with `provisional`. */
    save: cmd<SaveRequest, void>(),
  },
});
