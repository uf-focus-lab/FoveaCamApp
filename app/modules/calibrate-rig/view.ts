// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// What the calibration run's window shows, as plain functions.
// spec: docs/spec/application/calibrate-rig.md#the-window

import { isHalt, linkLost, WAITING_LINK, type StatusView } from "@lib/motion-status";
import type { ScaleSource } from "@lib/target-pattern";
import type { CanvasStatus } from "@lib/telecanvas";
import { primaryViewer } from "@lib/telecanvas-peer";
import { displayRow, panelRow, type Shown } from "@src/components/telecanvas/canvas-readout";
import type { Status } from "@src/ui/status";
import type { PlatformNote, RigApply, RigChange, RigFault, RigSaved, RigPlatform, RigQuantity, RigRun, RigVerdictName, Role } from "./contract";

// ---- quantities -------------------------------------------------------------

type Unit = { unit: string; scale: number; digits: number; sigmaDigits: number; /** Shown is what differs from it. */ nominal?: number };
const PX: Unit = { unit: "px", scale: 1, digits: 1, sigmaDigits: 2 };
const MM: Unit = { unit: "mm", scale: 1, digits: 1, sigmaDigits: 2 };
const MRAD: Unit = { unit: "mrad", scale: 1e3, digits: 2, sigmaDigits: 2 };
const MRAD_PER_V: Unit = { unit: "µrad/V", scale: 1e6 / 155, digits: 1, sigmaDigits: 2 };
const DEG: Unit = { unit: "°", scale: 180 / Math.PI, digits: 2, sigmaDigits: 3 };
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
  ["incidence", "incid.", "Angle the view meets the mirror at, at rest", DEG],
  ["fold", "fold", `Which way the mirror folds the view, from its nominal ${eye === "L" ? 0 : 180}°`, { ...MRAD, nominal: eye === "L" ? 0 : Math.PI }],
  ["d", "arm", "From the mirror to the camera's entrance pupil", MM],
  ["Tx0", "X/x", "Mirror turn about X per volt of x", MRAD_PER_V],
  ["Tx1", "X/y", "Mirror turn about X per volt of y", MRAD_PER_V],
  ["Ty0", "Y/x", "Mirror turn about Y per volt of x", MRAD_PER_V],
  ["Ty1", "Y/y", "Mirror turn about Y per volt of y", MRAD_PER_V],
] as const).map(([name, label, title, unit]) => [`${eye}.${name}`, label, title, unit]);

/** Solved with a prior and written, but without a limit of their own: name, how many, which. */
const CARRIED: Record<"eye" | "wide", [count: number, title: string]> = {
  eye: [18, "Carried, not judged: decentre ex and ey, mirror surface s, fovea distortion k, and the 14 higher terms of the mirror turns"],
  wide: [7, "Not judged and not saved: the display's shape"],
};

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
  /** The result cannot be saved because of it. */
  held: boolean;
  /** Has no limit, so no verdict. */
  carried: boolean;
}

export const PINNED_AT = 2 / 3;
const qualityOf = ({ sigma, tolerance }: RigQuantity) => sigma > 0 ? Math.min(1, Math.max(0, (2 - Math.log10(sigma / tolerance)) / 3)) : 0;

function quantityRow([name, label, title, u]: Row, q: RigQuantity | undefined): QuantityRow {
  if (!q) return { name, label, title: `${title}\nNot measured`, value: "—", sigma: "—", unit: u.unit, quality: null, state: "idle", verdict: null, held: false, carried: false };
  const known = q.verdict !== "unobservable" && Number.isFinite(q.sigma), sigma = q.sigma * u.scale, top = 10 ** (4 - Math.min(3, u.sigmaDigits));
  const [state, meaning] = VERDICT[q.verdict], tolerance = Number((q.tolerance * u.scale).toPrecision(2));
  return {
    name, label, unit: u.unit, state, verdict: q.verdict, quality: qualityOf(q),
    held: false, carried: false,
    value: known ? fixed((q.value - (u.nominal ?? 0)) * u.scale, u.digits) : "—",
    sigma: known ? `±${sigma < top ? sigma.toFixed(u.sigmaDigits) : `>${top}`}` : "—",
    title: `${title}\n${meaning} · pinned at ±${tolerance}${u.unit && ` ${u.unit}`}`,
  };
}

/** The quantities of one camera; the wide camera's column also holds the rig's, and the display's worst-known distance. */
export function quantityRows(run: RigRun, role: Role, apply: RigApply | null = null): QuantityRow[] {
  const quantities = (run.result?.reading ?? run.preview)?.quantities ?? [], by = new Map(quantities.map(q => [q.name, q]));
  const held = new Set(apply?.held), rows = ROWS[role].map(row => {
    const shown = quantityRow(row, by.get(row[0]));
    return held.has(row[0]) ? { ...shown, held: true, title: `${shown.title}\nHolds the result back` } : shown;
  });
  const [count, title] = CARRIED[role === "C" ? "wide" : "eye"];
  const carried: QuantityRow = { name: "carried", label: role === "C" ? "shape" : "carried", title, value: `${count}`, sigma: "", unit: "terms", quality: null, state: "idle", verdict: null, held: false, carried: true };
  if (role !== "C") return [...rows, carried];
  const distances = quantities.filter(q => /^target\d+\.distance$/.test(q.name)).sort((a, b) => (b.sigma || 0) - (a.sigma || 0));
  const each = distances.map(q => `${Number(q.name.match(/\d+/)![0]) + 1}: ${fixed(q.value, 1)} ±${q.sigma.toFixed(2)} mm`).sort();
  return [...rows, quantityRow(["target.distance", "display", ["Distance of the display, the least known", ...each].join("\n"), MM], distances[0]), carried];
}

/** "9/14": how many of the rows are pinned. */
export const pinnedOf = (rows: readonly QuantityRow[]) => `${rows.filter(r => r.verdict === "pinned").length}/${rows.filter(r => !r.carried).length}`;

// ---- what the run is at ------------------------------------------------------

export interface Doing { state: Status; label: string; /** Verbatim, when a fault or a block has one. */ code: string; title: string }

/** The two distances a run needs, and what lies between them. */
const NEAR_FAR_MM = [1500, 3000] as const, MIDDLE_MM = Math.sqrt(NEAR_FAR_MM[0] * NEAR_FAR_MM[1]);
/** What the display's next place is; the distance is the one of the two that is missing. */
function move(run: RigRun): [label: string, title: string] {
  const last = run.preview?.quantities.find(q => q.name === `target${run.placement.index - 1}.distance`);
  // Before anything measured it, the plan's order: near, then far.
  const far = last && last.sigma < last.value / 10 ? last.value < MIDDLE_MM : run.placement.index % 2 === 1, wanted = `≈${far ? "3" : "1.5"} m`;
  switch (run.next) {
    case "turn_display": return ["Turn display upside down", "Turn the display upside down where it stands, then Continue"];
    case "tilt_display": return [`Move to ${wanted} and tilt`, `Stand the display about ${wanted.slice(1)} from the rig and tilt it another way, then Continue`];
    default: return [`Move display to ${wanted}`, `Stand the display about ${wanted.slice(1)} from the rig, then Continue`];
  }
}
const BLOCKS: Record<string, string> = {
  not_ready: "Not ready", no_cameras: "Connect the cameras", no_controller: "Connect the controller", no_lens: "Run Intrinsic first", no_display: "Connect a display", halted: "Switch mirror output on", ambiguous_platform: "Leave one platform", unavailable: "Fix the platform",
  output: "Switch mirror output off",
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

/** What makes the display worse than it could be, but stops nothing. */
function displayWarning(canvas: CanvasStatus): RigFault | null {
  if (!canvas.display) return null;
  const shown = { canvas } as Shown, row = [panelRow(shown), displayRow(shown)].find(({ state, code }) => state === "warning" && code);
  return row ? { code: row.code, message: row.title } : null;
}

/** Why Start cannot work: the session's reason, else what this window sees of the display. */
export const startBlock = (blocked: RigFault | null, canvas: CanvasStatus): RigFault | null => blocked ?? displayFault(canvas);

/** Start is the next thing to do: nothing waits to be saved, or what is said asks for it. */
export const startNext = ({ label }: Pick<Doing, "label">, apply: RigApply | null, owed: boolean): boolean => (!apply && !owed) || /\bstart (again|near)/i.test(label);

export interface Known { run: RigRun; blocked: RigFault | null; apply: RigApply | null; saved: RigSaved | null; motion_status: StatusView | null }

/** Why Apply writes nothing, and the way on once Start works. */
const REFUSALS: Record<string, [why: string, then: string, state: Status]> = {
  solve_diverged: ["Diverged", "Start again", "fault"], not_pinned: ["Held", "Start again", "warning"], not_judged: ["Unjudged", "Start near 3 m", "warning"],
  solves_disagree: ["Not sure", "Start again", "warning"], worse_than_saved: ["Not better", "Start again", "warning"], baseline_changed: ["New baseline", "Start again", "warning"],
};
/** The newest write is the last thing that happened: nothing solved since waits for Apply. */
const settled = ({ apply, saved }: Pick<Known, "apply" | "saved">) => !!saved && (!apply || apply.saved || apply.reverted);

/** The one thing that matters now: what runs, or what the operator does next. `refused`: the last button press failed. */
export function doing(known: Known, canvas: CanvasStatus, refused: RigFault | null): Doing {
  const now = next(known, canvas);
  if (!refused || refused.code === now.code) return now;
  const then = now.label && ` · ${now.label}`;
  if (refused.code === "already_applied") return { ...now, label: `Already saved${now.state === "ok" ? "" : then}`, code: refused.code, title: `${refused.message}\n${now.title}` };
  return { state: "fault", label: `Refused${then}`, code: refused.code, title: `${refused.message}\n${now.title}` };
}

function next(known: Known, canvas: CanvasStatus): Doing {
  const { run, blocked, apply, saved, motion_status } = known, display = displayFault(canvas);
  if (run.phase !== "idle") {
    if (run.phase === "solving") return { state: "pending", label: "Solving", code: "", title: "Solving everything at once" };
    if (motion_status?.kind === "halted") return { state: "fault", label: linkLost(motion_status) ? BLOCKS.no_controller! : BLOCKS.halted!, code: "halted", title: `${linkLost(motion_status) ? "Connect the controller" : "Switch the mirror output on"}, then Continue takes the same step again` };
    if (display) return fault(DISPLAY_FAULTS[display.code]!, display);
    if (run.phase === "waiting" && run.repeat) return fault("Repeat placement", run.lastFault ?? { code: "no_poses", message: "" }, "warning");
    if (run.phase === "waiting" && run.next === "resume_output") return { state: "decide", label: "Continue", code: "", title: motion_status && (isHalt(motion_status) || motion_status.title === WAITING_LINK) ? `${motion_status.title} · Continue takes the same step again`
      : "The mirror output went off and is on again: Continue takes the same step again" };
    if (run.phase === "waiting" && run.next === "release_platform") return fault("Let the platform go", { code: "superseded", message: "Someone else drives the platform; once they are done, Continue takes the same pose again" }, "warning");
    if (run.phase === "waiting" && run.next) { const [label, title] = move(run); return { state: "decide", label, code: "", title }; }
    return { state: "pending", label: run.phase === "showing" ? "Drawing target" : "Keep still", code: "", title: "Nothing may move but the rig's own platform and mirrors" };
  }
  const { result, lastFault } = run, block = startBlock(blocked, canvas);
  /** What to do before Start works. */
  const ready = block && (blocked ? BLOCKS[block.code] : DISPLAY_FAULTS[block.code]);
  if (saved && settled(known) && (result || saved.controller !== "saved")) return writtenAs(saved);
  if (!result) {
    if (lastFault && lastFault.code !== "stopped") return fault(ready ?? "Start again", lastFault);
    if (block) return fault(ready ?? "Blocked", block, block.code === "not_ready" ? "pending" : ["no_cameras", "no_controller", "no_lens", "no_display"].includes(block.code) ? "decide" : "fault");
    const warning = displayWarning(canvas);
    if (warning) return fault("Check display, then Start", warning, "warning");
    return { state: "decide", label: "", code: "", title: "Ready: the display stands in front of the rig" };
  }
  const ended = result.ended?.code === "stopped" ? null : result.ended, why = apply?.fault;
  if (ended && why?.code !== "solve_diverged" && (!apply || why)) return fault(`Ended: ${(ready ?? "Start again").replace(/^./, c => c.toLowerCase())}`, ended);
  if (why) {
    const [label, then, state] = REFUSALS[why.code] ?? ["Not saved", "Start again", "warning"];
    return fault(`${label}${why.code === "not_pinned" ? ` ${apply!.held.length}` : ""} · ${ready ?? then}`, why, state);
  }
  if (ended) return fault("Ended: check, then Apply", ended, "warning");
  return apply ? { state: "decide", label: "Check, then Apply", code: result.ended?.code ?? "", title: result.ended?.message ?? "The run is complete" } : { state: "pending", label: "Comparing", code: "", title: "Comparing with the saved calibration" };
}

/** The label says as much as the code. */
const SAID = new Set(["halted", "no_cameras", "no_controller", "no_display", "not_ready", "not_pinned", "not_judged", "solve_diverged", "solves_disagree", "worse_than_saved", "baseline_changed", "already_applied", "pending", "local", "changed_since", "newer_on_controller"]);
export const inWords = (code: string) => code.replaceAll("_", " ");
/** The reason beside what to do, where neither the label nor a chip gives it. */
export const reasonOf = ({ code }: Doing, listed: readonly Chip[]) => SAID.has(code) || listed.some(chip => chip.code === code) ? "" : inWords(code);
/** The bar has it already. */
export const saidBy = (now: Doing, mark: Doing) => !!now.label && (now.label.startsWith(mark.label) || mark.title.startsWith(now.title));

/** Where the last write stands, and what is left to do. */
function writtenAs({ action, controller, refusal, held }: RigSaved): Doing {
  const done = action === "applied" ? "Saved" : "Reverted";
  if (controller === "pending") return { state: "warning", label: BLOCKS.output!, code: "pending", title: `${done} on this computer and in use; the controller takes its copy when the mirror output goes off` };
  if (controller === "local") return { state: "warning", label: refusal?.code === "no_controller" ? "Connect the controller" : refusal?.code === "newer_on_controller" ? "Resend replaces a newer set" : "Press Resend", code: refusal?.code ?? "local", title: `${done} on this computer and in use; the controller did not take its copy: ${refusal?.message ?? ""}` };
  if (held?.code === "changed_since") return { state: "idle", label: "Changed since this save", code: held.code, title: held.message };
  return { state: "ok", label: done, code: "", title: `${done} on this computer and on the controller` };
}

/** The run waits within a placement, not between two. */
export const midway = (next: RigRun["next"]) => next === "release_platform" || next === "resume_output";

export interface Step { fill: number; state: "done" | "now" | "wait" | "failed" | "todo" }
/** One segment for each placement, filled by its visits. */
export function steps({ phase, next, placement, pose, visit, repeat, result }: RigRun): Step[] {
  const part = pose.of ? Math.min(1, (Math.max(0, pose.index - 1) + (visit.of ? visit.index / visit.of : 0)) / pose.of) : 0;
  return Array.from({ length: placement.of }, (_, i): Step => {
    const n = i + 1;
    if (phase === "waiting" && !midway(next)) {
      if (n === placement.index && repeat) return { fill: 0, state: "failed" };
      return n <= placement.index ? { fill: 1, state: "done" } : { fill: 0, state: n === placement.index + 1 && !repeat ? "wait" : "todo" };
    }
    if (n !== placement.index) return n < placement.index ? { fill: 1, state: "done" } : { fill: 0, state: "todo" };
    if (phase !== "idle" && phase !== "solving") return { fill: part, state: "now" };
    return part === 1 || n <= (result?.placements ?? 0) && part === 0 ? { fill: 1, state: "done" } : { fill: part, state: "todo" };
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

export interface Fact { state: Status; text: string; title: string }
/** Above it the model misses the dots by clearly more than their noise. */
const FIT_LIMIT = 1.5;
/** An eye's attitude is pinned at 0.2 mrad; 0.6 px is that in the wide picture. */
const CHECK_LIMIT = { foveaMrad: 0.2, widePx: 0.6 };
const within = (values: readonly (number | null | undefined)[], limits: readonly number[]): Status =>
  values.every(v => v == null) ? "idle" : values.some((v, i) => (v ?? 0) > limits[i]!) ? "warning" : "ok";
export function fitOf(run: RigRun): Fact {
  const residual = (run.result?.reading ?? run.preview)?.residual;
  return { state: within([residual], [FIT_LIMIT]), text: residual == null ? "—" : `${residual.toFixed(2)} σ`, title: `What the dots miss the model by, in standard deviations: about 1 when it fits, too much above ${FIT_LIMIT}` };
}
export function checkOf({ result }: RigRun): Fact {
  const { poses, visits, foveaMrad, widePx } = result?.holdout ?? { poses: 0, visits: 0, foveaMrad: null, widePx: null };
  return { state: within([foveaMrad, widePx], [CHECK_LIMIT.foveaMrad, CHECK_LIMIT.widePx]), text: `${foveaMrad?.toFixed(3) ?? "—"} mrad ${widePx?.toFixed(2) ?? "—"} px`,
    title: `${poses || "No"} poses and ${visits || "no"} mirror visits the solve did not see, predicted from it: foveae and wide camera\nToo much above ${CHECK_LIMIT.foveaMrad} mrad or ${CHECK_LIMIT.widePx} px` };
}

const NOTES: Record<PlatformNote, string> = {
  datum_changed: "Homed or zeroed during the run: from there on its angles count for nothing",
  snap_unsupported: "Does not move to whole full motor steps",
  unidentified: "Has no id of its own",
};
export function platformOf(platform: RigPlatform, run: RigRun): Doing {
  const none: Doing = { state: "idle", label: "no platform", code: "", title: "Runs without a platform: you move the display, and what depends on the pan and tilt axes stays unobservable" };
  if (run.phase !== "idle" && run.platform === false) return none;
  if (platform.state === "absent") return none;
  if (platform.state === "ready") {
    const { platformId, platformNotes } = run, code = platformNotes[0] ?? "";
    return { state: code === "datum_changed" ? "warning" : "ok", label: platformId ?? platform.name, code,
      title: ["Carries the rig", ...(platformId ? [`${platform.name}: ${platformId}`] : []), ...platformNotes.map(n => `${n}: ${NOTES[n]}`)].join("\n") };
  }
  return { state: "fault", label: platform.name || "platforms", code: platform.state === "ambiguous" ? "ambiguous_platform" : platform.reason, title: [platform.name, platform.reason].filter(Boolean).join("\n") };
}

export interface Chip { code: string; count: number | null; state: Status; title: string }
const SOLVER_FAULTS: Record<string, string> = {
  solve_diverged: "The solve did not converge", no_platform: "No platform carried the rig, so its axes are unknown", single_depth: "The display stood at one distance only",
  markers_only: "No dots were found, only markers", scale_assumed: "Nothing measured the millimetres", platform_slip: "The platform was not where it said", halves_disagree: "The two halves of the capture disagree", solves_disagree: "Without the pictures kept to judge it, the solve finds another rig",
  lens_shape: "The lens has distortion the model has no term for", panel_shape: "The display is bent more than the model allows", platform_backlash: "The platform has backlash", mirror_drift: "The mirrors drifted while the run went on",
  mirror_shape: "The mirrors turn in a way the model has no term for",
};
/** What ended the run, what the solver found, then the pictures left out. */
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

export interface ChangeRow { name: string; label: string; title: string; unit: string; from: string; to: string; /** `writes`: Apply changes it; `same`: it writes the value that stands; `derived`: it follows from the rest. */ use: "writes" | "same" | "held" | "derived" | "none"; state: Status }
const CHANGES: readonly Row[] = [
  ["wide.f", "f", "Wide focal length", PX],
  ["wide.cx", "cx", "Wide principal point, across", PX],
  ["wide.cy", "cy", "Wide principal point, down", PX],
  ["wide.k1", "k1", "Wide radial distortion", NONE],
  ["wide.k2", "k2", "Wide radial distortion", NONE],
  ["wide.p1", "p1", "Wide tangential distortion", NONE],
  ["wide.p2", "p2", "Wide tangential distortion", NONE],
  ["baseline", "base", "Baseline between the two eyes", MM],
];
const EYE_NAMES = { L: "Left", R: "Right" } as const, AXES = ["x", "y", "roll"] as const;

/** Every number Apply changes, old and new, and what became of the measured mirrors. */
export function changeRows(apply: RigApply | null, saved: RigSaved | null = null): ChangeRow[] {
  const by = new Map<string, RigChange>(apply?.changes.map(c => [c.name, c]));
  const settledAs = saved && settled({ apply, saved }) ? saved : null, changed = settledAs?.held?.code === "changed_since";
  const [use, state]: [ChangeRow["use"], Status] = !apply ? ["none", "idle"] : apply.fault ? ["held", "idle"] : ["writes", changed ? "idle" : "ok"];
  const text = (v: number | null | undefined, u: Unit) => v == null ? "—" : fixed(v * u.scale, u.digits);
  const kept = (same: boolean): Pick<ChangeRow, "use" | "state"> => same && use === "writes" ? { use: "same", state: "idle" } : { use, state };
  const row = ([name, label, title, u]: Row): ChangeRow => {
    const { from, to } = by.get(name) ?? { from: null, to: null };
    return { name, label, title, unit: u.unit, from: text(from, u), to: text(to, u), ...kept(from === to) };
  };
  /** What the calibration misses the spared pictures by, before and after; worse is marked, though it may be allowed. */
  const aim = (eye: "L" | "R"): Pick<ChangeRow, "use" | "state"> => {
    const { from, to } = by.get(`${eye}.pointing`) ?? { from: null, to: null };
    const missing = apply?.fault?.code === "not_judged" ? "warning" : "idle", worse = from !== null && to !== null && to > from && text(to, MRAD) !== text(from, MRAD);
    return { use: apply ? "derived" : "none", state: !apply || changed ? "idle" : to === null ? missing : from === null ? "idle" : worse ? "warning" : "ok" };
  };
  const measured = apply?.mirrorDynamics, written = settledAs?.mirrorDynamics ?? null;
  const after = written ?? (measured === "none" || use !== "writes" ? measured : "stale"), named = { none: "none", current: "ok", stale: "stale" };
  return [
    ...CHANGES.map(row),
    ...(["L", "R"] as const).flatMap((eye): ChangeRow[] => {
      const drift = AXES.map(axis => by.get(`${eye}.drift.${axis}`)?.from), size = apply && Math.hypot(drift[0] ?? 0, drift[1] ?? 0);
      return [
        { ...row([`${eye}.pointing`, `aim ${eye}`, `${EYE_NAMES[eye]} eye: rms miss on pictures the solve did not see, mrad\nSaved: at the placement nearest 3 m; new: at every placement\nNot saved: it follows from the rest`, MRAD]), ...aim(eye) },
        row([`${eye}.zoom`, `zoom ${eye}`, `${EYE_NAMES[eye]} fovea image over wide image`, { ...NONE, digits: 3 }]),
        { name: `${eye}.drift`, label: `drift ${eye}`, unit: "mrad", ...kept(size === 0 && !by.get(`${eye}.drift.roll`)?.from), from: text(size, MRAD), to: apply ? "0.00" : "—",
          title: [`${EYE_NAMES[eye]} drift returns to zero: the new steering contains it`, apply && AXES.map((axis, i) => `${axis} ${text(drift[i] ?? 0, MRAD)}`).join(" · ") + " mrad"].filter(Boolean).join("\n") },
      ];
    }),
    { name: "mirrors", label: "mirrors", unit: "", use: after ? "derived" : "none", state: after === "stale" ? "warning" : "idle", from: measured ? named[measured] : "—", to: after ? named[after] : "—",
      title: `Mirror Dynamics${after === "stale" ? `: ${written || measured === "stale" ? "stale" : "stale after Apply"}, for they were measured through other steering; measure them again` : ": only used with the steering they were measured through"}` },
  ];
}

/** The run whose calibration is in force, before anything is started; its figures come with the next result. */
export function savedOf(saved: RigSaved | null): { text: string; state: Status; title: string } {
  if (!saved) return { text: "—", state: "idle", title: "No run is saved: the calibration in force comes from other apps\nIts figures show once a run ends" };
  const when = new Date(saved.at), changed = saved.held?.code === "changed_since", back = saved.action === "reverted";
  const day = [when.getFullYear(), when.getMonth() + 1, when.getDate()].map(n => `${n}`.padStart(2, "0")).join("-");
  return { text: back ? `${day} reverted` : changed ? `${day} changed` : day, state: back || changed ? "idle" : "ok",
    title: `${back ? "The calibration before the newest run is in force again since" : changed ? "Changed since the run saved" : "In force since the run saved"} ${when.toLocaleString()}\nIts figures show once a run ends` };
}

/** A button beside the saved numbers. */
export interface Save { action: "apply" | "resend" | "revert"; label: string; /** Why it does nothing now; null = it works. */ block: string | null; title: string; /** It is what `doing` asks for. */ primary: boolean }
const because = ({ code, message }: RigFault) => `${message}\n${code}`;

/** Saves a result, or sends the controller again what it refused. */
export function saveOf(known: Known): Save {
  const { run, apply, saved } = known, running = run.phase === "idle" ? null : "A run is in progress";
  if (saved?.controller === "local" && (settled(known) || apply?.fault)) {
    const block = running ?? (saved.refusal?.code === "no_controller" ? because(saved.refusal) : null);
    return { action: "resend", label: "Resend", block, title: `Send the controller its copy again\n${saved.refusal?.message ?? ""}`, primary: !block && settled(known) && saved.refusal?.code !== "newer_on_controller" };
  }
  const block = running ?? (!run.result || !apply ? "Nothing measured yet" : apply.saved ? "Already saved" : apply.fault && because(apply.fault));
  return { action: "apply", label: "Apply", block, title: apply ? consequences(apply) : "Save the result", primary: !block && !settled(known) };
}

/** Goes back to the calibration before the newest run. */
export function undoOf({ run, saved }: Known): Save {
  const block = run.phase !== "idle" ? "A run is in progress" : !saved ? "No run was saved" : saved.held && because(saved.held);
  return { action: "revert", label: "Revert", block, primary: false,
    title: saved ? `Go back to the calibration before ${new Date(saved.at).toLocaleString()}: lens, both eyes, baseline and drift` : "Go back to the calibration before the run" };
}

function consequences({ changes, mirrorDynamics }: RigApply): string {
  const of = (name: string) => changes.find(c => c.name === name), base = of("baseline");
  const misses = (["L", "R"] as const).map(eye => { const c = of(`${eye}.pointing`); return `${eye} ${[c?.from, c?.to].map(v => v == null ? "—" : fixed(v * MRAD.scale, MRAD.digits)).join(" → ")}`; });
  return [
    "Saves on this computer and on the controller, all or nothing:", "· wide lens", "· left and right steering and zoom",
    `· baseline ${base?.to?.toFixed(1)} mm${base && base.from === base.to ? ", unchanged: it gave the millimetres" : ""}`,
    "Resets:", "· drift L and R to 0, roll included", ...(mirrorDynamics === "none" ? [] : ["· Mirror Dynamics: stale until measured again"]),
    `Misses the pictures the solve did not see by, mrad: ${misses.join(" · ")}`,
    "The eyes' datapoints are then computed, not captured.",
  ].join("\n");
}

/** Under the buttons: what holds the result, or where the last write stands. */
export function saveMark(known: Known): Doing | null {
  const { apply, saved } = known;
  if (apply?.fault?.code === "solve_diverged") return { state: "fault", label: "Diverged", code: "", title: because(apply.fault) };
  if (apply?.held.length) return { state: "warning", label: `Held ${apply.held.length}`, code: "", title: `Not pinned: ${apply.held.join(", ")}` };
  if (!saved || !settled(known)) return null;
  const { state, title } = writtenAs(saved), { action, controller, held } = saved;
  return { state, title: `${title}\n${new Date(saved.at).toLocaleString()}`, code: "",
    label: controller === "pending" ? "Pending" : controller === "local" ? "Local" : held?.code === "changed_since" ? "Changed" : action === "applied" ? "Saved" : "Reverted" };
}
