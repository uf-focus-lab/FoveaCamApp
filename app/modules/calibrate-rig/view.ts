// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// What the calibration run's window shows, as plain functions.
// spec: docs/spec/application/calibrate-rig.md#the-window

import type { StatusView } from "@lib/motion-status";
import type { ScaleSource } from "@lib/target-pattern";
import type { CanvasStatus } from "@lib/telecanvas";
import { primaryViewer } from "@lib/telecanvas-peer";
import type { Status } from "@src/ui/status";
import type { RigApply, RigChange, RigFault, RigPlatform, RigQuantity, RigRun, RigVerdictName, Role } from "./contract";

// ---- quantities -------------------------------------------------------------

type Unit = { unit: string; scale: number; digits: number; sigmaDigits: number };
const PX: Unit = { unit: "px", scale: 1, digits: 1, sigmaDigits: 2 };
const MM: Unit = { unit: "mm", scale: 1, digits: 1, sigmaDigits: 2 };
const MRAD: Unit = { unit: "mrad", scale: 1e3, digits: 2, sigmaDigits: 2 };
const MRAD_PER_V: Unit = { unit: "µrad/V", scale: 1e6 / 155, digits: 1, sigmaDigits: 2 };
const NONE: Unit = { unit: "", scale: 1, digits: 4, sigmaDigits: 4 };

/** name, label, tooltip, unit. */
type Row = readonly [name: string, label: string, title: string, unit: Unit];
const SHARED_ROWS: readonly Row[] = [
  ["wide.f", "f", "Wide focal length", PX],
  ["wide.cx", "cx", "Wide principal point, across", PX],
  ["wide.cy", "cy", "Wide principal point, down", PX],
  ["wide.k1", "k1", "Wide radial distortion, second order", NONE],
  ["wide.k2", "k2", "Wide radial distortion, fourth order", NONE],
  ["wide.p1", "p1", "Wide tangential distortion", NONE],
  ["wide.p2", "p2", "Wide tangential distortion", NONE],
  ["baseline", "baseline", "Between the two eyes' centres of view", MM],
  ["axis.offset", "axes gap", "Shortest distance between the pan and the tilt axis", MM],
  ["axis.nonorthogonality", "axes ∠", "What the pan and tilt axes miss a right angle by", MRAD],
  ["lever.x", "lever x", "From where the axes meet to the wide camera", MM],
  ["lever.y", "lever y", "From where the axes meet to the wide camera", MM],
  ["lever.z", "lever z", "From where the axes meet to the wide camera", MM],
];
const eyeRows = (eye: "L" | "R"): Row[] => ([
  ["rx", "tilt", "Turned about the wide camera's x axis", MRAD],
  ["ry", "pan", "Turned about the wide camera's y axis", MRAD],
  ["rz", "roll", "Turned about the view axis", MRAD],
  ["x", "x", "Mirror from the wide camera, across", MM],
  ["y", "y", "Mirror from the wide camera, down", MM],
  ["z", "z", "Mirror from the wide camera, ahead", MM],
  ["f", "f", "Fovea focal length", PX],
  ["incidence", "incid.", "Angle the view meets the mirror at, at rest", MRAD],
  ["fold", "fold", "Which way the mirror folds the view", MRAD],
  ["d", "arm", "From the mirror to the camera's entrance pupil", MM],
  ["Tx0", "X/x", "Mirror turn about X per volt of x", MRAD_PER_V],
  ["Tx1", "X/y", "Mirror turn about X per volt of y", MRAD_PER_V],
  ["Ty0", "Y/x", "Mirror turn about Y per volt of x", MRAD_PER_V],
  ["Ty1", "Y/y", "Mirror turn about Y per volt of y", MRAD_PER_V],
] as const).map(([name, label, title, unit]) => [`${eye}.${name}`, label, title, unit]);

const ROWS: Record<Role, readonly Row[]> = { L: eyeRows("L"), C: SHARED_ROWS, R: eyeRows("R") };

const VERDICT: Record<RigVerdictName, [state: Status, title: string]> = {
  pinned: ["ok", "Pinned"],
  weak: ["warning", "Weak: known, but not well enough to save"],
  inconsistent: ["warning", "Inconsistent: the two halves of the capture disagree"],
  unobservable: ["idle", "Unobservable from this capture"],
};

const minus = (text: string) => text.replace("-", "−");
const fixed = (v: number, digits: number) => minus((Math.abs(v) < 0.5 * 10 ** -digits ? 0 : v).toFixed(digits));

export interface QuantityRow {
  name: string;
  label: string;
  title: string;
  value: string;
  sigma: string;
  unit: string;
  /** Fills as sigma shrinks: 0 at a hundred times the tolerance, `PINNED_AT` at it, 1 at a tenth. Null before an estimate. */
  quality: number | null;
  state: Status;
  verdict: RigVerdictName | null;
}

export const PINNED_AT = 2 / 3;
const qualityOf = ({ sigma, tolerance }: RigQuantity) => sigma > 0 ? Math.min(1, Math.max(0, (2 - Math.log10(sigma / tolerance)) / 3)) : 0;

function quantityRow([name, label, title, u]: Row, q: RigQuantity | undefined): QuantityRow {
  if (!q) return { name, label, title: `${title}\nNot measured`, value: "—", sigma: "—", unit: u.unit, quality: null, state: "idle", verdict: null };
  const known = q.verdict !== "unobservable" && Number.isFinite(q.sigma), sigma = q.sigma * u.scale, top = 10 ** (4 - Math.min(3, u.sigmaDigits));
  const [state, meaning] = VERDICT[q.verdict], tolerance = Number((q.tolerance * u.scale).toPrecision(2));
  return {
    name, label, unit: u.unit, state, verdict: q.verdict, quality: qualityOf(q),
    value: known ? fixed(q.value * u.scale, u.digits) : "—",
    sigma: known ? `±${sigma < top ? sigma.toFixed(u.sigmaDigits) : `>${top}`}` : "—",
    title: `${title}\n${meaning} · pinned at ±${tolerance}${u.unit && ` ${u.unit}`}`,
  };
}

/** The quantities of one camera; the wide camera's column also holds the rig's, and the display's worst-known distance. */
export function quantityRows(run: RigRun, role: Role): QuantityRow[] {
  const quantities = (run.result?.reading ?? run.preview)?.quantities ?? [], by = new Map(quantities.map(q => [q.name, q]));
  const rows = ROWS[role].map(row => quantityRow(row, by.get(row[0])));
  if (role !== "C") return rows;
  const distances = quantities.filter(q => /^target\d+\.distance$/.test(q.name)).sort((a, b) => (b.sigma || 0) - (a.sigma || 0));
  const each = distances.map(q => `${Number(q.name.match(/\d+/)![0]) + 1}: ${fixed(q.value, 1)} ±${q.sigma.toFixed(2)} mm`).sort();
  return [...rows, quantityRow(["target.distance", "display", ["Distance of the display, the least known", ...each].join("\n"), MM], distances[0])];
}

/** "9/14": how many of the rows are pinned. */
export const pinnedOf = (rows: readonly QuantityRow[]) => `${rows.filter(r => r.verdict === "pinned").length}/${rows.length}`;

// ---- what the run is at ------------------------------------------------------

export interface Doing { state: Status; label: string; /** Verbatim, when a fault or a block has one. */ code: string; title: string }

const MOVES: Record<NonNullable<RigRun["next"]>, [label: string, title: string]> = {
  move_display: ["Move display", "Stand the display at another distance, then Continue"],
  turn_display: ["Turn display upside down", "Turn the display upside down where it stands, then Continue"],
  tilt_display: ["Move and tilt display", "Give the display another distance and a tilt, then Continue"],
};
const BLOCKS: Record<string, string> = {
  not_ready: "Not ready", no_display: "Connect a display", halted: "Switch mirror output on", ambiguous_platform: "Leave one platform", unavailable: "Ready the platform",
};
/** Faults after which the display needs the operator. */
const DISPLAY_FAULTS: Record<string, string> = { display_covered: "Uncover the display", no_viewer: "Open TeleCanvas on the display", not_presented: "Show the TeleCanvas page" };

const fault = (label: string, { code, message }: RigFault, state: Status = "fault"): Doing => ({ state, label, code, title: message });

/** What covers or hides the target now. */
export function displayFault({ display, targetFault }: CanvasStatus): RigFault | null {
  const viewer = display && primaryViewer(display);
  if (targetFault === "display_covered" || viewer?.overlay) return { code: "display_covered", message: "The display's own controls cover the target." };
  if (!display || viewer) return null;
  return display.viewers.length ? { code: "not_presented", message: "Every page of the display is hidden." } : { code: "no_viewer", message: "No page has the TeleCanvas open." };
}

/** The one thing that matters now: what runs, or what the operator does next. `refused`: the last button press failed. */
export function doing({ run, blocked, apply, motion_status }: { run: RigRun; blocked: RigFault | null; apply: RigApply | null; motion_status: StatusView | null }, display: RigFault | null, refused: RigFault | null): Doing {
  if (run.phase !== "idle") {
    if (run.phase === "solving") return { state: "pending", label: "Solving", code: "", title: "Solving everything at once" };
    if (run.halted) return { state: "fault", label: BLOCKS.halted!, code: "halted", title: motion_status?.title ?? "The mirror output is off; the run goes on once it is back" };
    if (display) return fault(DISPLAY_FAULTS[display.code]!, display);
    if (run.phase === "waiting" && run.next) return { state: "decide", label: MOVES[run.next][0], code: "", title: MOVES[run.next][1] };
    return { state: "pending", label: run.phase === "showing" ? "Drawing target" : "Keep still", code: "", title: "Nothing may move but the rig's own platform and mirrors" };
  }
  if (refused) return fault("Refused", refused);
  const { result, lastFault } = run;
  if (!result) {
    if (lastFault) return fault("Nothing measured", lastFault, lastFault.code === "stopped" ? "idle" : "fault");
    if (blocked) return fault(BLOCKS[blocked.code] ?? "Blocked", blocked, blocked.code === "not_ready" ? "pending" : blocked.code === "no_display" ? "decide" : "fault");
    return { state: "decide", label: "Start", code: "", title: "Ready: the display stands in front of the rig" };
  }
  if (apply?.applied) return apply.applied === "local"
    ? { state: "warning", label: "Saved on this Mac only", code: "local", title: "The controller did not take its copy, and the app prefers the controller's" }
    : { state: "ok", label: apply.applied === "pending" ? "Saved, controller pending" : "Saved", code: "", title: apply.applied === "pending" ? "The controller takes its copy when the mirror output goes off" : "Saved on this Mac and on the controller" };
  if (apply?.fault) return fault("Nothing to save", apply.fault, apply.fault.code === "nothing_pinned" ? "warning" : "fault");
  if (result.ended && result.ended.code !== "stopped") return fault("Ended early", result.ended);
  return apply ? { state: "decide", label: "Check, then Apply", code: result.ended?.code ?? "", title: result.ended?.message ?? "The run is complete" } : { state: "pending", label: "Comparing", code: "", title: "Comparing with the saved calibration" };
}

export interface Step { fill: number; state: "done" | "now" | "wait" | "todo" }
/** One segment for each placement, filled by its visits. */
export function steps({ phase, placement, pose, visit, result }: RigRun): Step[] {
  return Array.from({ length: placement.of }, (_, i): Step => {
    const n = i + 1;
    if (phase === "idle" || phase === "solving") return n <= (result?.placements ?? 0) ? { fill: 1, state: "done" } : { fill: 0, state: "todo" };
    if (phase === "waiting") return n <= placement.index ? { fill: 1, state: "done" } : { fill: 0, state: n === placement.index + 1 ? "wait" : "todo" };
    if (n !== placement.index) return n < placement.index ? { fill: 1, state: "done" } : { fill: 0, state: "todo" };
    const done = pose.of ? (Math.max(0, pose.index - 1) + (visit.of ? visit.index / visit.of : 0)) / pose.of : 0;
    return { fill: Math.min(1, done), state: "now" };
  });
}

export const countOf = ({ index, of }: { index: number; of: number }) => of ? `${index}/${of}` : "—";

// ---- facts and faults -------------------------------------------------------

const SCALES: Record<ScaleSource, Doing> = {
  display: { state: "ok", label: "display", code: "", title: "Millimetres from the calibrated display" },
  board: { state: "ok", label: "board", code: "", title: "Millimetres from the measured board" },
  baseline: { state: "warning", label: "baseline", code: "", title: "Millimetres from the saved baseline: the display is not calibrated, so the baseline is not measured" },
  assumed: { state: "warning", label: "assumed", code: "", title: "Nothing measured the millimetres" },
};
/** What sets the millimetres; of the display that is connected, before a run. */
export function scaleOf(run: RigRun, { display }: CanvasStatus): Doing {
  const viewer = display && primaryViewer(display), scale = run.scale ?? (viewer ? viewer.calibrated ? "display" : "baseline" : null);
  return scale ? SCALES[scale] : { state: "idle", label: "—", code: "", title: "What sets the millimetres" };
}

export function platformOf(platform: RigPlatform, run: RigRun): Doing {
  const none: Doing = { state: "idle", label: "no platform", code: "", title: "Runs without a platform: you move the display, and what depends on the pan and tilt axes stays unobservable" };
  if (run.phase !== "idle" && run.platform === false) return none;
  if (platform.state === "absent") return none;
  if (platform.state === "ready") return { state: "ok", label: platform.name, code: "", title: "Carries the rig" };
  return { state: "fault", label: platform.name || "platforms", code: platform.state === "ambiguous" ? "ambiguous_platform" : platform.reason, title: platform.reason };
}

export interface Chip { code: string; count: number | null; state: Status; title: string }
const SOLVER_FAULTS: Record<string, string> = {
  solve_diverged: "The solve did not converge", no_platform: "No platform carried the rig, so its axes are unknown", single_depth: "The display stood at one distance only",
  markers_only: "No dots were found, only markers", scale_assumed: "Nothing measured the millimetres", platform_slip: "The platform was not where it said", halves_disagree: "The two halves of the capture disagree",
  lens_shape: "The lens has distortion the model has no term for", panel_shape: "The display is bent more than the model allows", platform_backlash: "The platform has backlash", mirror_drift: "The mirrors drifted while the run went on",
  mirror_shape: "The mirrors turn in a way the model has no term for",
};
/** Codes verbatim: what ended the run, what the solver found, then the pictures left out. */
export function chips(run: RigRun): Chip[] {
  const { result } = run, ended = result ? result.ended : run.phase === "idle" ? run.lastFault : null;
  const list: Chip[] = ended ? [{ code: ended.code, count: null, state: ended.code === "stopped" ? "idle" : "fault", title: `Ended the capture: ${ended.message}` }] : [];
  for (const code of result?.faults ?? [])
    list.push({ code, count: null, state: code === "solve_diverged" ? "fault" : code === "no_platform" ? "idle" : "warning", title: SOLVER_FAULTS[code] ?? code });
  for (const [code, count] of Object.entries(result?.skipped ?? run.faults).sort((a, b) => b[1] - a[1]))
    list.push({ code, count, state: "warning", title: `${count} pictures left out${run.lastFault?.code === code ? `: ${run.lastFault.message}` : ""}` });
  return list;
}

// ---- cameras ----------------------------------------------------------------

/** One path of points, for a line with round caps. */
export function dotPath(flat: readonly number[]): string {
  let path = "";
  for (let i = 0; i + 1 < flat.length; i += 2) path += `M${flat[i]} ${flat[i + 1]}h0`;
  return path;
}

/** 0 = never seen … 1 = seen often, for each cell of a map. */
export const cellLevels = (counts: readonly number[], enough: number) => counts.map(n => n ? Math.max(0.25, Math.min(1, n / enough)) : 0);

// ---- apply ------------------------------------------------------------------

export interface ChangeRow { name: string; label: string; title: string; unit: string; from: string; to: string; writes: boolean }
const CHANGES: readonly Row[] = [
  ["wide.f", "f", "Wide focal length", PX],
  ["wide.cx", "cx", "Wide principal point, across", PX],
  ["wide.cy", "cy", "Wide principal point, down", PX],
  ["wide.k1", "k1", "Wide radial distortion", NONE],
  ["wide.k2", "k2", "Wide radial distortion", NONE],
  ["wide.p1", "p1", "Wide tangential distortion", NONE],
  ["wide.p2", "p2", "Wide tangential distortion", NONE],
  ["baseline", "base", "Baseline between the two eyes", MM],
  ...(["L", "R"] as const).flatMap((eye): Row[] => {
    const side = eye === "L" ? "Left" : "Right";
    return [
      [`${eye}.pointing`, `aim ${eye}`, `${side} eye: how far the saved steering points beside the solved rig at 3 m, before and after`, MRAD],
      [`${eye}.zoom`, `zoom ${eye}`, `${side} fovea image over wide image`, { ...NONE, digits: 3 }],
      [`${eye}.drift.x`, `δx ${eye}`, `${side} drift, pan, part of the steering afterwards`, MRAD],
      [`${eye}.drift.y`, `δy ${eye}`, `${side} drift, tilt, part of the steering afterwards`, MRAD],
    ];
  }),
];
/** Every number Apply would touch, old and new; `writes` false: the old one stays. */
export function changeRows(apply: RigApply | null): ChangeRow[] {
  const by = new Map<string, RigChange>(apply?.changes.map(c => [c.name, c]));
  return CHANGES.map(([name, label, title, u]) => {
    const c = by.get(name), text = (v: number | null | undefined) => v == null ? "—" : fixed(v * u.scale, u.digits);
    return { name, label, unit: u.unit, from: text(c?.from), to: text(c?.to), writes: !!c?.writes,
      title: [title, c && (c.writes ? apply!.applied ? "Saved" : "Apply saves the new value" : "The saved value stays")].filter(Boolean).join("\n") };
  });
}

/** Why Apply does nothing now; null = it works. */
export function applyBlock(run: RigRun, apply: RigApply | null): string | null {
  if (run.phase !== "idle") return "A run is in progress";
  if (!run.result || !apply) return "Nothing measured yet";
  return apply.applied ? "Already saved" : apply.fault?.message ?? null;
}

/** What Apply does, naming what keeps the lens and the eyes from being saved. */
export function applyTitle(apply: RigApply | null): string {
  if (!apply) return "Save the result";
  const baseline = apply.changes.some(c => c.name === "baseline" && c.writes);
  if (apply.held.length) return `Save the baseline only. The lens and the eyes are saved together, and these are not pinned: ${apply.held.join(", ")}`;
  return `Save the lens and both eyes${baseline ? ", and the baseline" : "; the baseline stays"}`;
}
