// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { Bounded, MirrorRecord } from "core/Motion";
import type { Axis } from "./analysis";

/** How one axis of a measurement stands against the controller's record.
 *  none: nothing stored. check: the measurement cannot bound f₀ but holds
 *  the stored value. consistent: it holds the stored value and is no
 *  narrower. refines: it holds the stored value and is narrower. conflicts:
 *  the stored value lies outside it. */
/** no-evidence: the study could not bound f₀ (its interval reaches the
 *  search edge or lies far past the highest measured tone); it neither
 *  checks nor conflicts with the stored record, which stays. */
export type AxisVerdict = "none" | "no-evidence" | "check" | "consistent" | "refines" | "conflicts";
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

/** An f₀ interval reaching past this many times the highest measured tone
 *  carries no evidence. */
export const EVIDENCE_BAND_FACTOR = 4;
/** The fit's f₀ search range, Hz. */
export const RESONANCE_SEARCH_HZ: readonly [number, number] = [100, 1500];
const EDGE_TOLERANCE = 1.02;

/** Whether a measured f₀ interval says anything about f₀. */
export function hasEvidence(m: Interval, bandHz: number | null) {
  if (m.min <= RESONANCE_SEARCH_HZ[0] * EDGE_TOLERANCE || m.max >= RESONANCE_SEARCH_HZ[1] / EDGE_TOLERANCE) return false;
  return bandHz === null || m.max <= EVIDENCE_BAND_FACTOR * bandHz;
}

export function classifyAxis(stored: Bounded | null | undefined, measured: Bounded, bandHz: number | null = null): AxisComparison {
  const m = intervalOf(measured);
  if (stored === null || stored === undefined) return { verdict: "none", measured: m, stored: null };
  const s = intervalOf(stored);
  if (!hasEvidence(m, bandHz)) return { verdict: "no-evidence", measured: m, stored: s };
  const width = (i: Interval) => i.max - i.min;
  let verdict: AxisVerdict;
  if (s.value < m.min || s.value > m.max) verdict = "conflicts";
  else if (width(m) > Math.max(CHECK_WIDTH_RATIO * width(s), CHECK_WIDTH_FRACTION * s.value)) verdict = "check";
  else if (width(m) < width(s)) verdict = "refines";
  else verdict = "consistent";
  return { verdict, measured: m, stored: s };
}

/** `bandHz`: the highest tone the study measured on each axis. */
export function compareRecords(stored: MirrorRecord | null, measured: MirrorRecord,
                               bandHz: Partial<Record<Axis, number>> = {}): RecordComparison {
  return { x: classifyAxis(stored?.x.resonanceHz, measured.x.resonanceHz, bandHz.x ?? null),
    y: classifyAxis(stored?.y.resonanceHz, measured.y.resonanceHz, bandHz.y ?? null) };
}

/** The record Verify flies: each axis Save could write (no stored record,
 *  refines, or a conflict the operator may replace) from the measurement,
 *  every other axis as stored, since that is what stays on the controller. */
export function recordToVerify(stored: MirrorRecord | null, measured: MirrorRecord, comparison: RecordComparison): MirrorRecord {
  if (!stored) return measured;
  const flies = (a: Axis) => writesAxis(comparison[a], "replace");
  if (!flies("x") && !flies("y")) return stored;
  const axis = (a: Axis) => flies(a) ? { ...measured[a], tiltLimitRad: stored[a].tiltLimitRad } : stored[a];
  return { ...stored, filter: measured.filter, x: axis("x"), y: axis("y") };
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
