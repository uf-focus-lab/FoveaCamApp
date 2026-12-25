// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// What the self-calibration strip shows, as plain functions.
// spec: docs/spec/application/calibration.md#self-calibration-strip

import { DRIFT_PARAMETERS, MAX_CHANGE, parametersOf, type DriftParameter } from "@lib/drift-solve";
import type { StatusView } from "@lib/motion-status";
import type { EyeDrifts } from "@lib/pointing-drift";
import { STOPPED } from "@modules/calibrate-extrinsic/sequence-view";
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
}

const mrad = (v: number) => `${signed(v * 1e3, 2).trim()} mrad`;

/** `disagree`: too few matches support the estimate, however narrow its sigmas. */
export function parameterRows(estimate: SelfCalibration["estimate"], saved: EyeDrifts, disagree = false): ParameterRow[] {
  const now = parametersOf(saved);
  return DRIFT_PARAMETERS.map(name => {
    const [label, title] = NAMES[name], limit = MAX_CHANGE[name];
    const on = (v: number) => Math.min(1, Math.max(-1, v / limit));
    const row = { name, label, title: `${title} · saved ${mrad(now[name])} · bar ±${limit * 1e3} mrad`, saved: on(now[name]) };
    const e = estimate?.[name];
    if (!e) return { ...row, bar: null, value: "—", sigma: "—", status: "idle", statusTitle: "Not measured" };
    const kept = name === "vergence" && e.verdict !== "pinned";
    const change = e.value - now[name], jump = !kept && Math.abs(change) > limit;
    return {
      ...row,
      bar: { value: on(e.value), low: on(e.value - e.sigma), high: on(e.value + e.sigma) },
      value: signed(e.value * 1e3, 2),
      sigma: `±${e.sigma < 0.01 ? (e.sigma * 1e3).toFixed(2) : ">9.99"}`,
      status: kept ? "idle" : e.verdict !== "pinned" || disagree ? "warning" : jump ? "fault" : "ok",
      statusTitle: kept ? "Weak · the saved value stays" : e.verdict === "weak" ? "Weak" : e.verdict === "inconsistent" ? "Inconsistent" : disagree ? "The matches disagree" : jump ? `Changes by ${mrad(change)}, too much to save` : "Pinned",
    };
  });
}

/** Why Apply does nothing now; null = it works. */
export function applyBlock({ phase, estimate, applyFault, applied }: SelfCalibration): string | null {
  if (phase !== "idle") return "A self-calibration is running";
  if (!estimate) return "Nothing measured yet";
  if (applied) return "Already saved";
  return applyFault?.message ?? null;
}

/** Why Measure does nothing now; null = it works. */
export function measureBlock({ ready, mirror, field, motion_status }: { ready: boolean; mirror: unknown; field: number | null; motion_status: StatusView | null }): string | null {
  if (!ready || !mirror) return "Not ready";
  if (!field) return "The wide camera has no intrinsic calibration";
  return motion_status?.title ?? null;
}

type Fault = { code: string; message: string };

/** The strip's one state: what runs, what stopped it, or how good the result is. */
export function stripStatus(state: SelfCalibration, refused: Fault | null, motion: StatusView | null = null): { state: Status; title: string; code: string } {
  const { phase, grid, estimate, lastFault, applyFault, applied } = state;
  if (phase !== "idle") return { state: "pending", title: "Measuring", code: lastFault?.code ?? "" };
  const ended = refused ?? (lastFault && (!grid || grid.points.some(p => p.state === "pending")) ? lastFault : null);
  if (ended) return { state: STOPPED.includes(ended.code) ? "idle" : "fault", title: ended.message, code: ended.code };
  if (applyFault) return { state: "fault", title: applyFault.message, code: applyFault.code };
  if (!estimate) return motion ? { state: motion.state, title: motion.title, code: motion.text } : { state: "idle", title: "Not measured", code: "" };
  const skipped = grid?.points.filter(p => p.state === "skipped").length ?? 0;
  if (skipped) return { state: "warning", title: `${skipped} poses skipped`, code: lastFault?.code ?? "" };
  return { state: "ok", title: applied ? "Saved" : "Measured", code: "" };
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
