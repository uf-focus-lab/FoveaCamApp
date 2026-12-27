// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Every state of the calibration run's window, for the preview page and its
// tests. The numbers are made up; no rig produced them.

import { statusView } from "@lib/motion-status";
import type { CanvasStatus } from "@lib/telecanvas";
import { STATES as CANVAS } from "@src/components/telecanvas/preview/states";
import { NO_PLATFORM, NO_RUN, NONE_SEEN, type RigApply, type RigFault, type RigPlatform, type RigQuantity, type RigReading, type RigRun, type RigRunResult, type RigSaved, type RigSeen } from "../contract";

export interface RigState {
  blocked: RigFault | null; halted: boolean; platform: RigPlatform; run: RigRun; seen: RigSeen; apply: RigApply | null; saved: RigSaved | null;
  canvas: (typeof CANVAS)[string]; pendingWrites: number; refused: RigFault | null;
  /** The button that was just pressed once. */
  press?: string;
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
  ...NO_RUN, phase: "capturing", platform: true, platformId: "2e8a:000a/PTZ", placement: { index: 2, of: 3 }, pose: { index: 18, of: 50 }, visit: { index: 3, of: 5 },
  dots: { C: 204, L: 20, R: 19 }, targetDots: 209, scale: "display", exposureUs: { C: 16_667, L: 33_333, R: 33_333 }, bloomPx: { C: 0.04, L: 0.31, R: 0.28 },
  preview: reading(2.6, { "wide.k2": 7, "L.d": 9, "R.d": 11, "lever.z": 16, "target2.distance": 1e3 }), coverage: coverage(28), evidence: { ...evidence, bytes: 9_700_000 },
};
const RESULT: RigRunResult = { placements: 3, poses: 131, visits: 655, skipped: { too_few_dots: 4 }, ended: null, faults: [], slipped: [], holdout: { poses: 13, visits: 0, foveaMrad: 0.031, widePx: 0.042 }, reading: reading(1), solveMs: 41_200 };
const DONE: RigRun = { ...CAPTURING, phase: "idle", placement: { index: 3, of: 3 }, pose: { index: 50, of: 50 }, visit: { index: 5, of: 5 }, preview: reading(1.4), coverage: coverage(131), faults: RESULT.skipped, result: RESULT, evidence };
const finished = (result: Partial<RigRunResult>, run: Partial<RigRun> = {}): RigRun => ({ ...DONE, ...run, result: { ...RESULT, ...result } });

function applied(more: Partial<RigApply> = {}): RigApply {
  // What the columns show is what Apply writes.
  const solved = new Map(reading(1).quantities.map(q => [q.name, q.value]));
  const { held = [] } = more, c = (name: string, from: number | null, to: number | null) => ({ name, from, to: solved.get(name) ?? to });
  return { held, mirrorDynamics: "current", saved: false, reverted: false, fault: held.length ? { code: "not_pinned", message: `Not known well enough: ${held.join(", ")}.` } : null, changes: [
    c("wide.f", 3214.62, 3203.15), c("wide.cx", 721.3, 717.08), c("wide.cy", 541.02, 545.55), c("wide.k1", -0.0914, -0.0987), c("wide.k2", -0.1302, -0.0961), c("wide.p1", 0.0004, 0.0001), c("wide.p2", 0.0002, 0.0005),
    c("baseline", 200, 208.17),
    c("L.zoom", 8.742, 8.785), c("L.drift.x", 0.0011, 0), c("L.drift.y", -0.0006, 0), c("L.drift.roll", 0.0002, 0), c("L.pointing", 0.00184, 0.00006),
    c("R.zoom", 8.801, 8.779), c("R.drift.x", 0.0004, 0), c("R.drift.y", 0.0009, 0), c("R.drift.roll", 0, 0), c("R.pointing", 0.00231, 0.00007),
  ], ...more };
}
/** As after a run that only had the saved baseline to go by. */
const atBaseline = (r: RigReading): RigReading => ({ ...r, quantities: r.quantities.map(q => (q.name === "baseline" ? { ...q, value: 200, sigma: 0, verdict: "weak" as const } : q)) });
const REFUSED = { controller: "local", refusal: { code: "store_refused", message: "The controller is in safe mode and refuses store writes" } } as const;
const REVERTED = { action: "reverted", mirrorDynamics: "current", held: { code: "nothing_saved", message: "Already reverted." } } as const;
const reverted = (saved: Partial<RigSaved> = {}) => ({ ...wrote({ ...REVERTED, ...saved }), apply: applied({ reverted: true }) });
const NOT_CONNECTED = { code: "no_controller", message: "The controller is not connected." };
const DIVERGED = { code: "solve_diverged", message: "The solve did not converge." };
const SAVED: RigSaved = { action: "applied", at: "2026-12-25T10:22:41.000Z", controller: "saved", mirrorDynamics: "stale", refusal: null, held: null };
const wrote = (saved: Partial<RigSaved> = {}) => ({ canvas: READY, run: DONE, apply: applied({ saved: true }), saved: { ...SAVED, ...saved } });

const state = (more: Partial<RigState>): RigState =>
  ({ blocked: null, halted: false, platform: PLATFORM, run: NO_RUN, seen: NONE_SEEN, apply: null, saved: null, canvas: FULL, pendingWrites: 0, refused: null, ...more });
const covered: CanvasStatus = { ...CANVAS["Covered by the page's controls"]!.canvas };
const ALONE: RigRun = { ...CAPTURING, platform: false, platformId: null, placement: { index: 2, of: 6 }, pose: { index: 1, of: 1 }, visit: { index: 11, of: 25 }, scale: "baseline", warnings: ["uncalibrated"],
  preview: reading(5, { "wide.cx": 14, "wide.cy": 14 }, { without: RIG_ONLY }), coverage: coverage(2) };
const UNSURE = { "wide.k2": 6, "R.d": 3.4, "R.z": 3.1, "L.f": 5, "lever.z": 22 };

const HELD = ["wide.k2", "L.f", "R.z", "R.d"];
const WAITING: Partial<RigRun> = { phase: "waiting", placement: { index: 1, of: 3 }, pose: { index: 50, of: 50 }, visit: { index: 5, of: 5 } };
const STALLED = { platform: { state: "unavailable", name: "PTZ stage", reason: "Motor stalled" } as RigPlatform, blocked: { code: "unavailable", message: "PTZ stage: Motor stalled" } };
const PARTIAL_RUN = finished({ placements: 1, poses: 68, visits: 336, ended: { code: "motor_stalled", message: "The pan motor stalled at 7.2°." }, faults: ["single_depth"], holdout: { poses: 7, visits: 0, foveaMrad: 0.052, widePx: 0.05 }, reading: reading(1.9, { "wide.f": 12, "L.d": 9, "R.d": 9, "L.z": 6, "R.z": 6, "L.f": 9, "R.f": 9 }) }, { placement: { index: 2, of: 3 }, pose: { index: 19, of: 50 }, visit: { index: 1, of: 5 }, coverage: coverage(68) });

export const STATES: Record<string, RigState> = {
  "Idle, no display": state({ canvas: CANVAS["Page, waiting"]!, platform: NO_PLATFORM, blocked: { code: "no_display", message: "No TeleCanvas display is connected." } }),
  "Idle, no viewer": state({ canvas: CANVAS["Connected, no viewer"]! }),
  "Idle, display hidden": state({ canvas: CANVAS["Connected, hidden"]! }),
  "Idle, display covered": state({ canvas: CANVAS["Covered, no target"]! }),
  "Idle, display scaled": state({ canvas: CANVAS["Rescaled by the system"]! }),
  "Idle, platform not homed": state({ canvas: READY, platform: { state: "unavailable", name: "PTZ stage", reason: "Not homed" }, blocked: { code: "unavailable", message: "PTZ stage: Not homed" } }),
  "Ready": state({ canvas: READY }),
  "Capturing without a platform": state({ canvas: UNCALIBRATED, platform: NO_PLATFORM, run: ALONE, seen: SEEN }),
  "Capturing, partial dots": state({ run: { ...CAPTURING, placement: { index: 1, of: 3 }, pose: { index: 3, of: 50 }, dots: { C: 132, L: 8, R: 0 }, faults: { too_few_dots: 6, no_marker: 2 },
    preview: reading(12, {}, { without: [...RIG_ONLY, "target1.distance", "target2.distance"], residual: 2.31 }), coverage: coverage(3), lastFault: { code: "too_few_dots", message: "Too few dots in the R picture." } }, seen: PARTIAL }),
  "Capturing": state({ run: CAPTURING, seen: SEEN }),
  "Waiting, move the display": state({ run: { ...CAPTURING, ...WAITING, next: "move_display" }, seen: { ...NONE_SEEN, C: SEEN.C } }),
  "Waiting, turn the display": state({ run: { ...CAPTURING, ...WAITING, placement: { index: 2, of: 3 }, next: "turn_display" }, seen: { ...NONE_SEEN, C: SEEN.C } }),
  "Waiting, placement failed": state({ run: { ...CAPTURING, ...WAITING, placement: { index: 2, of: 3 }, pose: { index: 1, of: 50 }, visit: { index: 0, of: 5 }, next: "move_display", repeat: true, lastFault: { code: "no_corner_marker", message: "No corner marker of the target is in the wide picture." } } }),
  "Halted": state({ halted: true, run: { ...CAPTURING, phase: "waiting", next: "resume_output" }, seen: { ...NONE_SEEN, C: SEEN.C }, blocked: { code: "busy", message: "A run is in progress." } }),
  "Halted, output on again": state({ run: { ...CAPTURING, phase: "waiting", next: "resume_output" }, seen: { ...NONE_SEEN, C: SEEN.C }, blocked: { code: "busy", message: "A run is in progress." } }),
  "Display covered": state({ canvas: { ...FULL, canvas: covered }, run: { ...CAPTURING, faults: { display_covered: 1 }, lastFault: { code: "display_covered", message: "The display's own controls cover the target." } } }),
  "Ended early, platform fault": state({ canvas: READY, ...STALLED, run: PARTIAL_RUN, apply: applied({ held: ["wide.f", "L.z", "L.f", "L.d", "R.z", "R.f", "R.d"] }) }),
  "Solving": state({ canvas: READY, run: { ...DONE, phase: "solving", result: null } }),
  "Result, held": state({ canvas: READY, run: finished({ faults: ["halves_disagree"], reading: reading(1, UNSURE, { apart: ["R.d"], residual: 1.71 }) }), apply: applied({ held: HELD }) }),
  "Result, all pinned": state({ canvas: READY, run: DONE, apply: applied() }),
  "Result, baseline kept": state({ canvas: UNCALIBRATED, run: { ...DONE, scale: "baseline", warnings: ["uncalibrated"], result: { ...RESULT, faults: ["scale_assumed"], reading: atBaseline(RESULT.reading) } }, apply: { ...applied(), changes: applied().changes.map(c => (c.name === "baseline" ? { ...c, to: c.from } : c)) } }),
  "Result, worse than saved": state({ canvas: READY, run: finished({ holdout: { poses: 13, visits: 0, foveaMrad: 0.62, widePx: 0.71 } }), apply: applied({ fault: { code: "worse_than_saved", message: "The calibration in force points better at the poses the solve did not see." },
    changes: applied().changes.map(c => (c.name === "L.pointing" ? { ...c, from: 0.00031, to: 0.00094 } : c)) }) }),
  "Nothing pinned": state({ canvas: READY, platform: NO_PLATFORM, run: finished({ placements: 1, poses: 1, visits: 14, ended: { code: "stopped", message: "The run was stopped." }, faults: ["no_platform", "single_depth", "scale_assumed"], holdout: { poses: 0, visits: 0, foveaMrad: null, widePx: null }, reading: reading(28, {}, { without: RIG_ONLY }) }, { platform: false, scale: "baseline", placement: { index: 1, of: 6 }, pose: { index: 1, of: 1 }, visit: { index: 14, of: 25 }, coverage: coverage(1) }),
    apply: applied({ held: TRUTH.map(([n]) => n).filter(n => /^(wide|L|R)\./.test(n)), mirrorDynamics: "none", changes: applied().changes.map(c => (c.name.endsWith("pointing") ? { ...c, from: null, to: null } : c)) }) }),
  "Start pressed over a result": state({ canvas: READY, run: DONE, apply: applied(), press: "Start" }),
  "Saved": state(wrote()),
  "Saved, controller pending": state({ ...wrote({ controller: "pending" }), pendingWrites: 4 }),
  "Saved, controller refused": state(wrote(REFUSED)),
  "Revert pressed once": state({ ...wrote(), press: "Revert" }),
  "Reverted": state(reverted()),
  "Reverted, controller pending": state({ ...reverted({ controller: "pending" }), pendingWrites: 4 }),
  "Reverted, controller refused": state({ ...reverted(REFUSED), pendingWrites: 4 }),
  "Restarted after a save": state({ canvas: READY, saved: SAVED }),
  "Restarted, controller pending": state({ canvas: READY, saved: { ...SAVED, controller: "pending" }, pendingWrites: 4 }),
  "Restarted, controller refused": state({ canvas: READY, saved: { ...SAVED, ...REFUSED }, pendingWrites: 4 }),
  "Restarted, no controller": state({ canvas: READY, saved: { ...SAVED, controller: "local", refusal: NOT_CONNECTED, held: NOT_CONNECTED } }),
  "Revert withdrawn": state(wrote({ held: { code: "changed_since", message: "Calibrated or edited since: wide lens, baseline." } })),
  "Result, diverged": state({ canvas: READY, run: finished({ faults: ["solve_diverged"], reading: reading(4, {}, { residual: 8.4 }), holdout: { poses: 13, visits: 0, foveaMrad: 4.1, widePx: 3.7 } }), apply: applied({ held: HELD, fault: DIVERGED, changes: applied().changes.map(c => (c.name.endsWith("pointing") ? { ...c, to: 0.0041 } : c)) }) }),
  "Result, unjudged": state({ canvas: READY, platform: NO_PLATFORM, run: finished({ placements: 6, poses: 6, visits: 60, skipped: {}, faults: ["no_platform"], holdout: { poses: 0, visits: 12, foveaMrad: 0.041, widePx: null }, reading: reading(1.6, {}, { without: RIG_ONLY }) }, { platform: false, placement: { index: 6, of: 6 }, pose: { index: 1, of: 1 }, faults: {} }),
    apply: applied({ fault: { code: "not_judged", message: "No picture near 3 m was left to compare the calibrations by." }, changes: applied().changes.map(c => (c.name.endsWith("pointing") ? { ...c, from: null, to: null } : c)) }) }),
  "Already applied": state({ ...wrote(), refused: { code: "already_applied", message: "This result is already saved." } }),
  "Continue refused": state({ run: { ...CAPTURING, ...WAITING, next: "move_display" }, seen: { ...NONE_SEEN, C: SEEN.C }, refused: { code: "timeout", message: "The session did not answer within 5 s." } }),
  "Waiting, tilt the display": state({ canvas: UNCALIBRATED, platform: NO_PLATFORM, run: { ...ALONE, phase: "waiting", placement: { index: 2, of: 6 }, visit: { index: 10, of: 10 }, next: "tilt_display" }, seen: { ...NONE_SEEN, C: SEEN.C } }),
  "Waiting, display covered": state({ canvas: { ...FULL, canvas: covered }, run: { ...CAPTURING, ...WAITING, next: "move_display" } }),
  "Result, held, display covered": state({ canvas: { ...FULL, canvas: covered }, run: finished({ reading: reading(1, UNSURE) }), apply: applied({ held: HELD }) }),
  "Result, slightly worse": state({ canvas: READY, run: DONE, apply: applied({ changes: applied().changes.map(c => (c.name === "L.pointing" ? { ...c, from: 0.00006, to: 0.00015 } : c)) }) }),
  "Saved, newer on the controller": state(wrote({ controller: "local", refusal: { code: "newer_on_controller", message: "The controller holds a calibration from elsewhere, newer than the one that waits here." } })),
  "Apply refused": state({ canvas: READY, run: DONE, apply: applied({ fault: { code: "baseline_changed", message: "The stored baseline changed after the run began." } }), refused: { code: "baseline_changed", message: "The stored baseline changed after the run began." } }),
  "Capturing, datum changed": state({ run: { ...CAPTURING, platformNotes: ["datum_changed"] }, seen: SEEN }),
  "Capturing, platform unidentified": state({ run: { ...CAPTURING, platformId: null, platformNotes: ["unidentified"] }, seen: SEEN }),
  "Capturing, snap unsupported": state({ run: { ...CAPTURING, platformId: null, platformNotes: ["snap_unsupported", "unidentified"] }, seen: SEEN }),
  "Ended early, another platform": state({ canvas: READY, run: { ...PARTIAL_RUN, result: { ...PARTIAL_RUN.result!, ended: { code: "platform_changed", message: "platform was 2e8a:000a/PTZ and is now 2e8a:000a/Arm." } } }, apply: applied({ held: ["wide.f", "L.z", "L.f", "L.d", "R.z", "R.f", "R.d"] }) }),
  "Result, datum changed": state({ canvas: READY, run: { ...DONE, platformNotes: ["datum_changed", "snap_unsupported"] }, apply: applied() }),
  "Waiting, platform taken": state({ run: { ...CAPTURING, phase: "waiting", next: "release_platform", lastFault: { code: "superseded", message: "Someone else drives the platform." } }, seen: { ...NONE_SEEN, C: SEEN.C } }),
};

/** The motion status the session publishes for a state. */
export const motionOf = ({ halted }: RigState) => (halted ? HALTED_VIEW : null);
const HALTED_VIEW = statusView({ kind: "halted" });
