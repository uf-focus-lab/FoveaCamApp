// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { Bounded, MirrorRecord } from "core/Motion";
import type { Axis } from "./analysis";

/** How one axis of a measurement stands against the controller's record.
 *  none: nothing stored. check: the measurement cannot bound f₀ but holds
 *  the stored value. consistent: it holds the stored value and is no
 *  narrower. refines: it holds the stored value and is narrower. conflicts:
 *  the stored value lies outside it. */
export type AxisVerdict = "none" | "check" | "consistent" | "refines" | "conflicts";
export type AxisChoice = "keep" | "replace";
export type Interval = { value: number; min: number; max: number };
export type AxisComparison = { verdict: AxisVerdict; measured: Interval; stored: Interval | null };
export type RecordComparison = Record<Axis, AxisComparison>;
/** The operator's answer to each conflicting axis, per eye. */
export type AxisChoices = Partial<Record<"L" | "R", Partial<Record<Axis, AxisChoice>>>>;

const AXES = ["x", "y"] as const;
/** A measured f₀ interval this many times the stored one's width, or this
 *  fraction of the stored value, does not bound f₀: it only checks it. */
const CHECK_WIDTH_RATIO = 2;
const CHECK_WIDTH_FRACTION = 0.5;

export const intervalOf = (b: Bounded): Interval => typeof b === "number" ? { value: b, min: b, max: b }
  : { value: b.value, min: b.min ?? b.value, max: b.max ?? b.value };

export function classifyAxis(stored: Bounded | null | undefined, measured: Bounded): AxisComparison {
  const m = intervalOf(measured);
  if (stored === null || stored === undefined) return { verdict: "none", measured: m, stored: null };
  const s = intervalOf(stored);
  const width = (i: Interval) => i.max - i.min;
  let verdict: AxisVerdict;
  if (s.value < m.min || s.value > m.max) verdict = "conflicts";
  else if (width(m) > Math.max(CHECK_WIDTH_RATIO * width(s), CHECK_WIDTH_FRACTION * s.value)) verdict = "check";
  else if (width(m) < width(s)) verdict = "refines";
  else verdict = "consistent";
  return { verdict, measured: m, stored: s };
}

export function compareRecords(stored: MirrorRecord | null, measured: MirrorRecord): RecordComparison {
  return { x: classifyAxis(stored?.x.resonanceHz, measured.x.resonanceHz), y: classifyAxis(stored?.y.resonanceHz, measured.y.resonanceHz) };
}

/** Whether an axis takes the measurement: always without a stored record
 *  or when it refines; a conflict only when the operator replaces it. */
export const writesAxis = (c: AxisComparison, choice?: AxisChoice) =>
  c.verdict === "none" || c.verdict === "refines" || (c.verdict === "conflicts" && choice === "replace");

/** Conflicting axes the operator has not answered. */
export const unresolvedAxes = (comparison: RecordComparison, choices: Partial<Record<Axis, AxisChoice>> = {}) =>
  AXES.filter(axis => comparison[axis].verdict === "conflicts" && !choices[axis]);

/** The record to write: each written axis whole from the measurement (its
 *  tilt limit as stored), every other axis as stored; voltage and slew
 *  limits as stored. Null when nothing changes. */
export function recordToWrite(stored: MirrorRecord | null, measured: MirrorRecord, comparison: RecordComparison,
                              choices: Partial<Record<Axis, AxisChoice>> = {}): MirrorRecord | null {
  if (!stored) return measured;
  const written = AXES.filter(axis => writesAxis(comparison[axis], choices[axis]));
  if (!written.length) return null;
  const axis = (a: Axis) => written.includes(a) ? { ...measured[a], tiltLimitRad: stored[a].tiltLimitRad } : stored[a];
  return { ...stored, filter: measured.filter, x: axis("x"), y: axis("y") };
}
