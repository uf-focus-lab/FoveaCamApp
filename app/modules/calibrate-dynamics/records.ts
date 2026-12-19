// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { Bounded, MirrorAxis, MirrorRecord } from "core/Motion";
import type { Axis } from "./analysis";
import { NOMINAL_MIRROR } from "./plant";

/** How one axis of a measurement stands against the controller's record,
 *  judged on f₀:
 *  - none: nothing stored.
 *  - no-evidence: the study could not bound f₀ (its interval reaches the
 *    search edge or lies far past the highest measured tone).
 *  - unconfirmed: the interval holds the stored f₀ but is too wide to
 *    confirm it for the planner.
 *  - consistent: a confirming interval that holds the stored f₀.
 *  - refines: a confirming interval, narrower than the stored one, that holds it.
 *  - conflicts: the stored f₀ lies outside the interval. */
export type AxisVerdict = "none" | "no-evidence" | "unconfirmed" | "consistent" | "refines" | "conflicts";
export type AxisChoice = "keep" | "replace";
export type Interval = { value: number; min: number; max: number };
export type Param = "resonanceHz" | "q" | "delayUs" | "gainRadPerVolt";
export const PARAMS: readonly Param[] = ["resonanceHz", "q", "delayUs", "gainRadPerVolt"];
/** Why each measured parameter that is no measurement is not one. */
export type ParamGaps = Partial<Record<Param, string>>;
export type AxisComparison = { verdict: AxisVerdict; measured: Interval; stored: Interval | null; gaps: ParamGaps;
  /** Half the measured f₀ interval, % of f₀: past CONFIRM_HALF_WIDTH a
   *  conflict contradicts the stored value without pinning a better one. */
  halfWidthPct: number };
export type RecordComparison = Record<Axis, AxisComparison>;
/** The operator's answer to each conflicting axis, per eye. */
export type AxisChoices = Partial<Record<"L" | "R", Partial<Record<Axis, AxisChoice>>>>;

const AXES = ["x", "y"] as const;
/** The planner needs f₀ to about this fraction: a measured interval whose
 *  half-width is wider cannot confirm a stored f₀. */
export const CONFIRM_HALF_WIDTH = 0.02;

export const intervalOf = (b: Bounded): Interval => typeof b === "number" ? { value: b, min: b, max: b }
  : { value: b.value, min: b.min ?? b.value, max: b.max ?? b.value };

/** An f₀ interval reaching past this many times the highest measured tone
 *  carries no evidence. */
export const EVIDENCE_BAND_FACTOR = 4;
/** The fit's search ranges: f₀ in Hz and Q. */
export const RESONANCE_SEARCH_HZ: readonly [number, number] = [100, 1500];
export const Q_SEARCH: readonly [number, number] = [0.5, 100];
const EDGE_TOLERANCE = 1.02;
/** A fitted delay at or under this, µs, sits on its zero bound. */
const DELAY_PINNED_US = 1;

const touches = (m: Interval, [lo, hi]: readonly [number, number]) => m.min <= lo * EDGE_TOLERANCE || m.max >= hi / EDGE_TOLERANCE;

/** Whether a measured f₀ interval says anything about f₀. */
export function hasEvidence(m: Interval, bandHz: number | null) {
  if (touches(m, RESONANCE_SEARCH_HZ)) return false;
  return bandHz === null || m.max <= EVIDENCE_BAND_FACTOR * bandHz;
}

/** The measured parameters that are no measurement: an f₀ or Q bound on
 *  its search edge, a delay on its zero bound, a gain without an interval. */
export function paramGaps(measured: MirrorAxis, bandHz: number | null = null): ParamGaps {
  const gaps: ParamGaps = {};
  const f0 = intervalOf(measured.resonanceHz), q = intervalOf(measured.q);
  const delay = intervalOf(measured.delayUs), gain = intervalOf(measured.gainRadPerVolt);
  if (touches(f0, RESONANCE_SEARCH_HZ))
    gaps.resonanceHz = `interval ${f0.min.toFixed(0)}–${f0.max.toFixed(0)} Hz reaches the search edge (${RESONANCE_SEARCH_HZ.join("–")} Hz)`;
  else if (bandHz !== null && f0.max > EVIDENCE_BAND_FACTOR * bandHz)
    gaps.resonanceHz = `interval reaches past ${EVIDENCE_BAND_FACTOR}× the highest rate measured (${bandHz} Hz)`;
  if (touches(q, Q_SEARCH)) gaps.q = `interval ${q.min.toFixed(1)}–${q.max.toFixed(1)} reaches the search edge (${Q_SEARCH.join("–")})`;
  if (delay.value <= DELAY_PINNED_US) gaps.delayUs = "pinned at its zero bound";
  if (!(gain.max > gain.min)) gaps.gainRadPerVolt = "no interval";
  return gaps;
}

export function classifyAxis(stored: MirrorAxis | null | undefined, measured: MirrorAxis, bandHz: number | null = null): AxisComparison {
  const m = intervalOf(measured.resonanceHz), gaps = paramGaps(measured, bandHz);
  const halfWidthPct = 50 * (m.max - m.min) / m.value;
  if (stored === null || stored === undefined) return { verdict: "none", measured: m, stored: null, gaps, halfWidthPct };
  const s = intervalOf(stored.resonanceHz);
  if (gaps.resonanceHz) return { verdict: "no-evidence", measured: m, stored: s, gaps, halfWidthPct };
  const width = (i: Interval) => i.max - i.min;
  let verdict: AxisVerdict;
  if (s.value < m.min || s.value > m.max) verdict = "conflicts";
  else if (width(m) / 2 > CONFIRM_HALF_WIDTH * m.value) verdict = "unconfirmed";
  else if (width(m) < width(s)) verdict = "refines";
  else verdict = "consistent";
  return { verdict, measured: m, stored: s, gaps, halfWidthPct };
}

/** `bandHz`: the highest tone the study measured on each axis. */
export function compareRecords(stored: MirrorRecord | null, measured: MirrorRecord,
                               bandHz: Partial<Record<Axis, number>> = {}): RecordComparison {
  return { x: classifyAxis(stored?.x, measured.x, bandHz.x ?? null), y: classifyAxis(stored?.y, measured.y, bandHz.y ?? null) };
}

/** An axis as a save leaves it: each measured parameter that is a
 *  measurement, every other one (and the tilt limit) as stored. */
export function mergedAxis(stored: MirrorAxis, measured: MirrorAxis, gaps: ParamGaps): MirrorAxis {
  const axis = { ...stored };
  for (const param of PARAMS) if (!gaps[param]) (axis as Record<Param, Bounded>)[param] = measured[param];
  return axis;
}

/** Whether an axis takes the measurement: always without a stored record
 *  or when it refines; a conflict only when the operator replaces it. */
export const writesAxis = (c: AxisComparison, choice?: AxisChoice) =>
  c.verdict === "none" || c.verdict === "refines" || (c.verdict === "conflicts" && choice === "replace");

/** What stands in for a stored axis when nothing is stored: the nominal
 *  mirror's f₀ and Q, the fit's delay and gain (flagged, never pinned to a
 *  search edge as a measurement). */
export const nominalAxis = (measured: MirrorAxis): MirrorAxis => ({ ...measured,
  resonanceHz: NOMINAL_MIRROR.resonanceHz, q: NOMINAL_MIRROR.q });
export const PARAM_NAME: Record<Param, string> = { resonanceHz: "f₀", q: "Q", delayUs: "delay", gainRadPerVolt: "gain" };

function record(stored: MirrorRecord | null, measured: MirrorRecord, comparison: RecordComparison, takes: (a: Axis) => boolean) {
  if (!stored) {
    if (!AXES.some(a => Object.keys(comparison[a].gaps).length)) return measured;
    stored = { ...measured, x: nominalAxis(measured.x), y: nominalAxis(measured.y) };
  }
  const written = AXES.filter(takes);
  if (!written.length) return stored;
  const axis = (a: Axis) => written.includes(a) ? mergedAxis(stored[a], measured[a], comparison[a].gaps) : stored[a];
  return { ...stored, filter: measured.filter, x: axis("x"), y: axis("y") };
}

/** The record Verify flies: what a save could leave on the controller, each
 *  axis Save could write (no stored record, refines, or a conflict the
 *  operator may replace) merged from the measurement, every other as stored. */
export function recordToVerify(stored: MirrorRecord | null, measured: MirrorRecord, comparison: RecordComparison): MirrorRecord | null {
  return record(stored, measured, comparison, a => writesAxis(comparison[a], "replace"));
}

/** Conflicting axes the operator has not answered. */
export const unresolvedAxes = (comparison: RecordComparison, choices: Partial<Record<Axis, AxisChoice>> = {}) =>
  AXES.filter(axis => comparison[axis].verdict === "conflicts" && !choices[axis]);

/** The record to write: each written axis's measured parameters (only
 *  those that are measurements), every other parameter and axis as stored;
 *  voltage and slew limits as stored. Null when nothing changes or nothing
 *  stored and the measurement is incomplete. */
export function recordToWrite(stored: MirrorRecord | null, measured: MirrorRecord, comparison: RecordComparison,
                              choices: Partial<Record<Axis, AxisChoice>> = {}): MirrorRecord | null {
  const next = record(stored, measured, comparison, a => writesAxis(comparison[a], choices[a]));
  return next === stored ? null : next;
}
