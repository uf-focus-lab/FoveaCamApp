// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// What the self-calibration strip shows, as plain functions.
// spec: docs/spec/application/calibration.md#self-calibration-strip

import { DRIFT_PARAMETERS, MAGNIFICATION_SIGMA, MAX_CHANGE, MAX_MAGNIFICATION_CHANGE, parametersOf, type DriftParameter } from "@lib/drift-solve";
import { EYES, type Eye } from "@lib/eyes";
import { OUTPUT_OFF, type StatusView } from "@lib/motion-status";
import type { EyeDrifts } from "@lib/pointing-drift";
import { inWords, STOPPED } from "@modules/calibrate-extrinsic/sequence-view";
import type { Status } from "@src/ui/status";
import type { ResidualArrow, SelfCalibration } from "./contract";

const NAMES: Record<DriftParameter, [label: string, title: string]> = {
  gaze: ["Pan", "Both eyes turned the same way"],
  vergence: ["Vergence", "The eyes turned against each other"],
  tiltL: ["Tilt L", "Left eye up or down"],
  tiltR: ["Tilt R", "Right eye up or down"],
  rollL: ["Roll L", "Left camera and mirror turned about the view axis"],
  rollR: ["Roll R", "Right camera and mirror turned about the view axis"],
};

const signed = (v: number, digits: number) => {
  const text = Math.abs(v).toFixed(digits);
  return `${Number(text) === 0 ? " " : v < 0 ? "−" : "+"}${text}`;
};

export interface ParameterRow {
  name: DriftParameter;
  label: string;
  title: string;
  /** Along a bar from −1 to 1, one being the largest change that may be saved; null before an estimate. */
  bar: { value: number; low: number; high: number } | null;
  saved: number;
  value: string;
  sigma: string;
  status: Status;
  statusTitle: string;
  /** Apply leaves the saved value. */
  kept: boolean;
}

const mrad = (v: number) => `${signed(v * 1e3, 2).trim()} mrad`;

/** `disagree`: too few matches support the estimate, however narrow its sigmas. */
export function parameterRows({ estimate, applies }: Pick<SelfCalibration, "estimate" | "applies">, saved: EyeDrifts, disagree = false): ParameterRow[] {
  const now = parametersOf(saved);
  return DRIFT_PARAMETERS.map(name => {
    const [label, title] = NAMES[name], limit = MAX_CHANGE[name];
    const on = (v: number) => Math.min(1, Math.max(-1, v / limit));
    const row = { name, label, title: `${title} · saved ${mrad(now[name])} · bar ±${limit * 1e3} mrad`, saved: on(now[name]) };
    const e = estimate?.[name];
    if (!e) return { ...row, bar: null, value: "—", sigma: "—", status: "idle", statusTitle: "Not measured", kept: false };
    const kept = !applies.includes(name);
    const change = e.value - now[name], jump = !kept && Math.abs(change) > limit;
    return {
      ...row,
      bar: { value: on(e.value), low: on(e.value - e.sigma), high: on(e.value + e.sigma) },
      value: signed(e.value * 1e3, 2),
      sigma: `±${e.sigma < 0.01 ? (e.sigma * 1e3).toFixed(2) : ">9.99"}`,
      status: e.verdict === "inconsistent" ? "warning" : kept ? "idle" : e.verdict === "weak" || disagree ? "warning" : jump ? "fault" : "ok",
      statusTitle: (e.verdict === "inconsistent" ? "Inconsistent, the poses disagree by more than the noise" : e.verdict === "weak" ? "Weak"
        : disagree ? "The matches disagree" : jump ? `Changes by ${mrad(change)}, too much to save` : "Pinned") + (kept ? " · the saved value stays" : ""),
      kept,
    };
  });
}

export interface MagnificationRow extends Omit<ParameterRow, "name"> {
  eye: Eye;
  /** The stored magnification, empty before an estimate; `value` is the measured one. */
  old: string;
}

const percent = (v: number, digits = 1) => `${(v * 100).toFixed(digits)} %`;

/** Each eye's magnification, stored and measured, along the largest change Apply stores. */
export function magnificationRows(magnification: SelfCalibration["magnification"], disagree = false): MagnificationRow[] {
  return EYES.map(eye => {
    const side = eye === "L" ? "Left" : "Right", m = magnification?.[eye];
    const row = { eye, label: `Zoom ${eye}`, saved: 0 };
    if (!m) return { ...row, title: `${side} fovea image over wide image · bar ±${percent(MAX_MAGNIFICATION_CHANGE, 0)}`,
      bar: null, old: "", value: "—", sigma: "—", status: "idle", statusTitle: "Not measured", kept: false };
    const from = m.stored ?? m.value, change = m.value / from - 1;
    const on = (v: number) => Math.min(1, Math.max(-1, v / MAX_MAGNIFICATION_CHANGE));
    const relative = `${signed(change * 100, 2).trim()} %`;
    return {
      ...row,
      title: `${side} fovea image over wide image · ${m.stored?.toFixed(4) ?? "none stored"} → ${m.value.toFixed(4)}${m.stored ? ` (${relative})` : ""} · bar ±${percent(MAX_MAGNIFICATION_CHANGE, 0)}`,
      bar: { value: on(change), low: on(change - m.sigma), high: on(change + m.sigma) },
      old: m.stored?.toFixed(2) ?? "—",
      value: m.value.toFixed(2),
      sigma: `±${m.sigma < 0.0999 ? (m.sigma * 100).toFixed(2) : ">9.9"}`,
      kept: !m.applies,
      status: !m.pinned ? "idle" : !m.applies || disagree ? "warning" : "ok",
      statusTitle: !m.pinned ? `Weak, above ${percent(MAGNIFICATION_SIGMA)} · the stored value stays`
        : !m.applies ? `Differs by more than ${percent(MAX_MAGNIFICATION_CHANGE, 0)} · the stored value stays` : disagree ? "The matches disagree" : "Pinned",
    };
  });
}

/** What Apply does, naming the rows it leaves as they are. */
export function applyTitle(rows: readonly { label: string; kept: boolean }[]): string {
  const kept = rows.filter(row => row.kept).map(row => row.label);
  return `Save the measured drift and zoom${kept.length ? `, but not ${kept.join(", ")}` : ""}`;
}

/** Why Apply does nothing now; null = it works. */
export function applyBlock({ phase, estimate, applyFault, applied }: SelfCalibration): string | null {
  if (phase !== "idle") return "A self-calibration is running";
  if (!estimate) return "Nothing measured yet";
  if (applied) return "Already saved";
  return applyFault?.message ?? null;
}

export const NO_FIELD = "The wide camera has no intrinsic calibration";

/** Why Measure does nothing now, the first cause that is true; null = it works. The range may be left open.
 *  `controller`: what the title bar and the pads show of it. Without the wide intrinsic there is no mirror angle either. */
export function measureBlock({ ready, mirror, field, motion_status }: { ready: boolean; mirror: unknown; field: number | null; motion_status: StatusView | null },
  controller: { connected: boolean; outputOff: boolean }): string | null {
  if (!ready) return "Waiting for the cameras";
  if (!controller.connected) return "The controller is not connected";
  if (!field) return NO_FIELD;
  if (controller.outputOff) return OUTPUT_OFF;
  if (motion_status?.kind === "halted") return motion_status.title;
  return mirror ? null : "The mirror angles are not known: no steering calibration";
}

type Fault = { code: string; message: string };

/** The strip's one state: what runs, what stopped it, or how good the result is. */
export function stripStatus(state: SelfCalibration, refused: Fault | null): { state: Status; title: string; text: string } {
  const { phase, grid, estimate, lastFault, applyFault, applied } = state;
  const skipped = grid?.points.filter(p => p.state === "skipped").length ?? 0, left = skipped ? `${skipped} skipped` : "";
  if (phase !== "idle") return { state: "pending", title: "Measuring", text: left };
  const ended = refused ?? (lastFault && (!grid || grid.points.some(p => p.state === "pending")) ? lastFault : null);
  if (ended) return { state: STOPPED.includes(ended.code) ? "idle" : "fault", ...inWords(ended) };
  if (applyFault) return { state: "fault", ...inWords(applyFault) };
  if (!estimate) return { state: "idle", title: "Not measured", text: "" };
  if (applied) return { state: "ok", title: "Saved", text: "Saved" };
  if (skipped) return { state: "warning", title: `${skipped} poses skipped${lastFault ? ` · ${inWords(lastFault).title}` : ""}`, text: left };
  const unsure = DRIFT_PARAMETERS.filter(name => estimate[name].verdict === "inconsistent").map(name => NAMES[name][0]);
  if (unsure.length) return { state: "warning", title: `${unsure.join(", ")} differ between poses`, text: "poses differ" };
  return { state: "ok", title: "Measured", text: "" };
}

/** Frame px a typical "before" arrow is drawn at. */
const TARGET_PX = 90;
/** Frame px of the bar beside the arrows. */
export const SCALE_BAR = 100;
const SCALES = [1, 2, 5, 10, 20, 50, 100, 200];

/** How many times their length the arrows are drawn: the largest round factor that keeps nine in ten short. */
export function arrowScale(residuals: readonly ResidualArrow[]): number {
  const lengths = residuals.filter(r => r.inlier).map(({ before }) => Math.hypot(before.x, before.y)).sort((a, b) => a - b);
  const long = lengths[Math.floor(lengths.length * 0.9)] ?? 0;
  return SCALES.filter(s => s * long <= TARGET_PX).at(-1) ?? 1;
}

/** One path of lines from each match along its residual, `scale` times as long. */
export function arrowPath(residuals: readonly ResidualArrow[], which: "before" | "after", scale: number): string {
  return residuals.map(r => `M${r.at.x.toFixed(1)} ${r.at.y.toFixed(1)}l${(r[which].x * scale).toFixed(1)} ${(r[which].y * scale).toFixed(1)}`).join("");
}
