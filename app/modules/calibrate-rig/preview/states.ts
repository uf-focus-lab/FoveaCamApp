// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Every state of the calibration run's window, for the preview page and its
// tests. The numbers are made up; no rig produced them.

import { statusView } from "@lib/motion-status";
import type { CanvasStatus } from "@lib/telecanvas";
import { STATES as CANVAS } from "@src/components/telecanvas/preview/states";
import { NO_PLATFORM, NO_RUN, NONE_SEEN, type RigApply, type RigFault, type RigPlatform, type RigQuantity, type RigReading, type RigRun, type RigRunResult, type RigSeen } from "../contract";

export interface RigState {
  blocked: RigFault | null; halted: boolean; platform: RigPlatform; run: RigRun; seen: RigSeen; apply: RigApply | null;
  canvas: (typeof CANVAS)[string]; pendingWrites: number; refused: RigFault | null;
}

/** name, true value, sigma of a full run, tolerance. */
const TRUTH: [string, number, number, number][] = [
  ["wide.f", 3203.15, 0.31, 1.6], ["wide.cx", 717.08, 0.42, 1], ["wide.cy", 545.55, 0.38, 1], ["wide.k1", -0.0987, 0.0011, 0.005], ["wide.k2", -0.0961, 0.024, 0.1], ["wide.p1", 0.0001, 0.00008, 0.0005], ["wide.p2", 0.0005, 0.00007, 0.0005],
  ["baseline", 208.17, 0.18, 1], ["axis.offset", -4.56, 0.31, 1], ["axis.nonorthogonality", -0.00075, 0.00006, 0.0002], ["lever.x", -1.09, 0.42, 1], ["lever.y", 6.15, 0.39, 1], ["lever.z", 40.13, 0.66, 1],
  ["target0.distance", 1544.3, 0.22, 1], ["target1.distance", 3068.9, 0.47, 1], ["target2.distance", 2213.4, 0.36, 1],
  ...(["L", "R"] as const).flatMap((e, i): [string, number, number, number][] => [
    [`${e}.rx`, [0.0045, 0.0072][i]!, 0.00004, 0.0002], [`${e}.ry`, [-0.003, -0.0058][i]!, 0.00005, 0.0002], [`${e}.rz`, [-0.0063, 0.0076][i]!, 0.00006, 0.0002],
    [`${e}.x`, [-102.47, 105.45][i]!, 0.21, 1], [`${e}.y`, [0.42, 3.35][i]!, 0.19, 1], [`${e}.z`, [10.99, 20.78][i]!, 0.44, 1], [`${e}.f`, [28739.9, 28715.6][i]!, 4.1, 14.4],
    [`${e}.incidence`, [0.5262, 0.5804][i]!, 0.0006, 0.002], [`${e}.fold`, [-0.0049, 3.1595][i]!, 0.0005, 0.002], [`${e}.d`, [38.5, 47.54][i]!, 0.61, 1],
    [`${e}.Tx0`, [0.08173, -0.0755][i]!, 0.000021, 0.0000775], [`${e}.Tx1`, [-0.00022, -0.00047][i]!, 0.000019, 0.0000775], [`${e}.Ty0`, [-0.00042, 0.00071][i]!, 0.00002, 0.0000775], [`${e}.Ty1`, [0.07686, -0.07903][i]!, 0.000022, 0.0000775],
  ]),
];
const RIG_ONLY = ["axis.offset", "axis.nonorthogonality", "lever.x", "lever.y", "lever.z"];

/** `loose`: how many times wider than after a full run; `of`: other factors by name. */
function reading(loose: number, of: Record<string, number> = {}, { without = [], apart = [], residual = 1.02 }: { without?: string[]; apart?: string[]; residual?: number } = {}): RigReading {
  return { residual, quantities: TRUTH.map(([name, value, sigma, tolerance]): RigQuantity => {
    if (without.includes(name)) return { name, value: 0, sigma: 1e6, tolerance, verdict: "unobservable" };
    const s = sigma * (of[name] ?? loose);
    return { name, value: value + s * Math.sin(value * 91), sigma: s, tolerance,
      verdict: s <= tolerance ? "pinned" : apart.includes(name) ? "inconsistent" : s <= 10 * tolerance ? "weak" : "unobservable" };
  }) };
}

/** A grid of dots with a few missing, as the detector would report it. */
function grid(cols: number, rows: number, cell: number, keep: (i: number) => boolean, turn = 0.04, at = [720, 540]): number[] {
  return Array.from({ length: cols * rows }, (_, i) => i).filter(keep).flatMap(i => {
    const x = (i % cols - (cols - 1) / 2) * cell, y = (Math.floor(i / cols) - (rows - 1) / 2) * cell;
    return [Math.round(at[0]! + x - turn * y), Math.round(at[1]! + y + turn * x)];
  }).filter((_, i, all) => { const j = i - (i % 2); return all[j]! > 0 && all[j]! < 1440 && all[j + 1]! > 0 && all[j + 1]! < 1080; });
}
const SEEN: RigSeen = { C: grid(19, 11, 38, i => i % 43 !== 7), L: grid(5, 4, 262, () => true, 0.02, [690, 520]), R: grid(5, 4, 262, i => i !== 3, -0.03, [742, 556]) };
const PARTIAL: RigSeen = { C: grid(19, 11, 38, i => i % 19 < 12), L: grid(5, 4, 262, i => i % 5 < 2, 0.02, [690, 520]), R: [] };

function coverage(poses: number): NonNullable<RigRun["coverage"]> {
  const reach = Math.min(1, 0.25 + poses / 60);
  const field = (cols: number, rows: number, top: number) => Array.from({ length: cols * rows }, (_, i) => {
    const x = (i % cols + .5) / cols * 2 - 1, y = (Math.floor(i / cols) + .5) / rows * 2 - 1, r = Math.hypot(x * .8, y * .9);
    return r < reach ? Math.ceil(top * (1 - r / (reach + .25)) * Math.min(1, poses / 40 + .2)) : 0;
  });
  return { poses, sensor: field(16, 12, 90), travel: { L: field(8, 8, 9), R: field(8, 8, 9) } };
}

const PLATFORM: RigPlatform = { state: "ready", name: "PTZ stage", reason: "" };
const FULL = CANVAS["Target shown"]!, READY = CANVAS["Connected, calibrated"]!, UNCALIBRATED = CANVAS["Target, baseline scale"]!;
const evidence = { path: "/Users/operator/Pictures/FoveaCam/2026-12-25/calibrate-rig-101530/detections.jsonl", bytes: 18_400_000 };
const CAPTURING: RigRun = {
  ...NO_RUN, phase: "capturing", platform: true, placement: { index: 2, of: 3 }, pose: { index: 18, of: 50 }, visit: { index: 3, of: 5 },
  dots: { C: 204, L: 20, R: 19 }, targetDots: 209, scale: "display", exposureUs: { C: 16_667, L: 33_333, R: 33_333 }, bloomPx: { C: 0.04, L: 0.31, R: 0.28 },
  preview: reading(2.6, { "wide.k2": 7, "L.d": 9, "R.d": 11, "lever.z": 16, "target2.distance": 1e3 }), coverage: coverage(28), evidence: { ...evidence, bytes: 9_700_000 },
};
const RESULT: RigRunResult = { placements: 3, poses: 131, visits: 655, skipped: { too_few_dots: 4 }, ended: null, faults: [], slipped: [], holdout: { poses: 13, foveaMrad: 0.031, widePx: 0.042 }, reading: reading(1), solveMs: 41_200 };
const DONE: RigRun = { ...CAPTURING, phase: "idle", placement: { index: 3, of: 3 }, pose: { index: 50, of: 50 }, visit: { index: 5, of: 5 }, preview: reading(1.4), coverage: coverage(131), faults: RESULT.skipped, result: RESULT, evidence };
const finished = (result: Partial<RigRunResult>, run: Partial<RigRun> = {}): RigRun => ({ ...DONE, ...run, result: { ...RESULT, ...result } });

function applied({ held = [], records = !held.length, baseline = true, fault = null, applied = null }: Partial<Omit<RigApply, "changes">> & { records?: boolean; baseline?: boolean } = {}): RigApply {
  const c = (name: string, from: number | null, to: number, writes = records) => ({ name, from, to, writes });
  return { held, fault, applied, changes: [
    c("wide.f", 3214.62, 3203.15), c("wide.fy", 3213.9, 3203.15), c("wide.cx", 721.3, 717.08), c("wide.cy", 541.02, 545.55), c("wide.k1", -0.0914, -0.0987), c("wide.k2", -0.1302, -0.0961), c("wide.p1", 0.0004, 0.0001), c("wide.p2", 0.0002, 0.0005),
    c("baseline", 200, 208.17, baseline),
    c("L.zoom", 8.742, 8.785), c("L.drift.x", 0.0011, 0), c("L.drift.y", -0.0006, 0), c("L.pointing", 0.00184, 0.00006),
    c("R.zoom", 8.801, 8.779), c("R.drift.x", 0.0004, 0), c("R.drift.y", 0.0009, 0), c("R.pointing", 0.00231, 0.00007),
  ] };
}

const state = (more: Partial<RigState>): RigState =>
  ({ blocked: null, halted: false, platform: PLATFORM, run: NO_RUN, seen: NONE_SEEN, apply: null, canvas: FULL, pendingWrites: 0, refused: null, ...more });
const covered: CanvasStatus = { ...CANVAS["Covered by the page's controls"]!.canvas };
const ALONE: RigRun = { ...CAPTURING, platform: false, placement: { index: 2, of: 6 }, pose: { index: 1, of: 1 }, visit: { index: 11, of: 25 }, scale: "baseline", warnings: ["uncalibrated"],
  preview: reading(5, { "wide.cx": 14, "wide.cy": 14 }, { without: RIG_ONLY }), coverage: coverage(2) };
const UNSURE = { "wide.k2": 6, "R.d": 3.4, "R.z": 3.1, "L.f": 5, "lever.z": 22 };

export const STATES: Record<string, RigState> = {
  "Idle, no display": state({ canvas: CANVAS["Connected, no viewer"]!, platform: NO_PLATFORM, blocked: { code: "no_display", message: "No TeleCanvas display is connected." } }),
  "Idle, display not fit": state({ canvas: CANVAS["Rescaled by the system"]! }),
  "Idle, platform not homed": state({ canvas: READY, platform: { state: "unavailable", name: "PTZ stage", reason: "Not homed" }, blocked: { code: "unavailable", message: "PTZ stage: Not homed" } }),
  "Ready": state({ canvas: READY }),
  "Capturing without a platform": state({ canvas: UNCALIBRATED, platform: NO_PLATFORM, run: ALONE, seen: SEEN }),
  "Capturing, partial dots": state({ run: { ...CAPTURING, placement: { index: 1, of: 3 }, pose: { index: 3, of: 50 }, dots: { C: 132, L: 8, R: 0 }, faults: { too_few_dots: 6, no_marker: 2 },
    preview: reading(12, {}, { without: [...RIG_ONLY, "target1.distance", "target2.distance"] }), coverage: coverage(3), lastFault: { code: "too_few_dots", message: "Too few dots in the R picture." } }, seen: PARTIAL }),
  "Capturing": state({ run: CAPTURING, seen: SEEN }),
  "Waiting for the operator": state({ run: { ...CAPTURING, phase: "waiting", placement: { index: 1, of: 3 }, pose: { index: 50, of: 50 }, visit: { index: 5, of: 5 }, next: "turn_display" }, seen: { ...NONE_SEEN, C: SEEN.C } }),
  "Halted": state({ halted: true, run: { ...CAPTURING, halted: true }, seen: { ...NONE_SEEN, C: SEEN.C }, blocked: { code: "busy", message: "A run is in progress." } }),
  "Display covered": state({ canvas: { ...FULL, canvas: covered }, run: { ...CAPTURING, faults: { display_covered: 1 }, lastFault: { code: "display_covered", message: "The display's own controls cover the target." } } }),
  "Platform fault ended": state({ canvas: READY, platform: { state: "unavailable", name: "PTZ stage", reason: "Motor stalled" }, blocked: { code: "unavailable", message: "PTZ stage: Motor stalled" },
    run: finished({ placements: 1, poses: 68, visits: 336, ended: { code: "motor_stalled", message: "The pan motor stalled at 7.2°." }, faults: ["single_depth"], holdout: { poses: 7, foveaMrad: 0.052, widePx: 0.05 }, reading: reading(1.9, { "wide.f": 12, "L.d": 9, "R.d": 9, "L.z": 6, "R.z": 6, "L.f": 9, "R.f": 9 }) }, { placement: { index: 2, of: 3 }, coverage: coverage(68) }),
    apply: applied({ held: ["wide.f", "L.z", "L.f", "L.d", "R.z", "R.f", "R.d"] }) }),
  "Solving": state({ canvas: READY, run: { ...DONE, phase: "solving", result: null } }),
  "Result, mixed": state({ canvas: READY, run: finished({ faults: ["halves_disagree"], reading: reading(1, UNSURE, { apart: ["R.d"] }) }), apply: applied({ held: ["wide.k2", "L.f", "R.z", "R.d"] }) }),
  "Result, all pinned": state({ canvas: READY, run: DONE, apply: applied() }),
  "Nothing pinned": state({ canvas: READY, platform: NO_PLATFORM, run: finished({ placements: 1, poses: 1, visits: 14, ended: { code: "stopped", message: "The run was stopped." }, faults: ["no_platform", "single_depth", "scale_assumed"], holdout: { poses: 0, foveaMrad: null, widePx: null }, reading: reading(28, {}, { without: RIG_ONLY }) }, { platform: false, scale: "baseline", placement: { index: 2, of: 6 }, coverage: coverage(1) }),
    apply: applied({ held: TRUTH.map(([n]) => n).filter(n => /^(wide|L|R)\./.test(n)), baseline: false, fault: { code: "nothing_pinned", message: "Nothing that could be saved is known well enough." } }) }),
  "Applied, controller pending": state({ canvas: READY, run: DONE, apply: applied({ applied: "pending" }), pendingWrites: 4 }),
};

/** The motion status the session publishes for a state. */
export const motionOf = ({ halted }: RigState) => (halted ? HALTED_VIEW : null);
const HALTED_VIEW = statusView({ kind: "halted" });
