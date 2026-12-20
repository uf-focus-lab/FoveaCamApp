// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { DETECT_LEVEL, PATTERN_DUTY_TOLERANCE_PP, PATTERN_HZ_TOLERANCE, type PatternVerdict, type PatternView } from "./procedure";

const VERDICTS: Record<PatternVerdict, string> = {
  ok: "", clipped: "Clipped", saturated: "Saturated", continuous: "Not flashing", "off-comb": "Off comb",
  "long-dots": "Long dots", missing: "Missing dots", clock: "No pulse clock", still: "Mirror did not move",
  unresolvable: "Dots cannot be parted", "too-bright": "LED too bright for slow rings", "too-dim": "LED too dim for the pulse clock",
  "no-pitch": "Dot pitch not measured",
};

/** Why an eye's pattern failed, as the operator reads it. */
export function patternReason(view: PatternView | null | undefined) {
  if (!view || view.verdict === "ok") return "";
  const text = VERDICTS[view.verdict];
  if (view.verdict === "no-pitch" && view.swingCheck?.reason) return text + " · " + view.swingCheck.reason;
  const u = view.unresolved;
  if (!u) return text;
  return text + (u.limit === "travel" ? " · too little travel inside the aim limit"
    : u.suggestedHz ? ` · PWM ≤ ${u.suggestedHz} Hz` : " · sweep too fast");
}

/** A readout's check: passed, failed, measured but undecided, or nothing to judge. */
export type ReadoutMark = "ok" | "fault" | "unknown" | null;

const signedPct = (v: number) => (v > 0 ? "+" : v < 0 ? "−" : "±") + Math.abs(v).toFixed(1) + "%";
const sig = (v: number) => String(Number(v.toPrecision(2)));

/** An eye's header readouts: the pulse clock's and the dot pitch's error
 *  against the set PWM, and the duty as the operator checks it. */
export function patternReadouts(view: PatternView | null | undefined, hz: number, dutyPct: number, clockHz?: number | null) {
  const off = (f: number) => Math.abs(f / hz - 1) > PATTERN_HZ_TOLERANCE;
  const delta = (f: number | null | undefined) => f == null ? "—" : signedPct(100 * (f / hz - 1));
  const clock = view?.measuredHz ?? clockHz ?? null;
  const pitchHz = view?.smearHz ?? null;
  const noPitch = view?.verdict === "no-pitch";
  const pitchTitle = pitchHz != null
    ? `Dot pitch ${pitchHz.toFixed(2)} Hz against the set ${hz} Hz · pass within ±${100 * PATTERN_HZ_TOLERANCE}%`
    : noPitch ? `Dot pitch not measured · ${view?.swingCheck?.reason ?? "no swing read"}` : "Dot pitch";
  const judged = (failed: boolean, measured: boolean): ReadoutMark => failed ? "fault" : measured ? "ok" : null;
  const clockFailed = clock != null && off(clock), pitchFailed = noPitch || (pitchHz != null && off(pitchHz));
  return {
    clock: { hz: clock, text: delta(clock), failed: clockFailed, mark: judged(clockFailed, clock != null) },
    pitch: { hz: pitchHz, text: delta(pitchHz), failed: pitchFailed, title: pitchTitle, mark: judged(pitchFailed, pitchHz != null) },
    duty: duty(view, dutyPct),
  };
}

/** Duty as the operator checks it: a measured duty as measured; a bound
 *  as a bound, checked when it already rules out long dots. The tooltip
 *  states the pulse brightness against the camera's range. */
function duty(view: PatternView | null | undefined, set: number) {
  const w = view?.dutyWindow;
  const range = w ? ` · this LED's pulses: slowest ring's turning point ${sig(set / w.max)}× full scale at the least gain,` +
    ` one pulse ${sig(DETECT_LEVEL * set / w.min * 100)}% of full scale at the highest; at the set duty that supports ${sig(w.min)}–${sig(w.max)}%` : "";
  const within = (pct: number) => pct <= set + PATTERN_DUTY_TOLERANCE_PP;
  if (view?.verdict === "too-bright" || view?.verdict === "too-dim")
    return { text: set.toFixed(2) + "%", mark: "fault" as ReadoutMark, muted: false, failed: true, title: `Set ${set}%` + range };
  if (!view || view.dutyPct === null) return { text: "—", mark: null as ReadoutMark, muted: true, failed: false, title: "Dot length over pitch" + range };
  if (!view.dutyAtMost) {
    const failed = view.verdict === "long-dots";
    return { text: view.dutyPct.toFixed(2) + "%", mark: (failed ? "fault" : within(view.dutyPct) ? "ok" : null) as ReadoutMark, muted: false, failed,
      title: `Dot length over pitch · set ${set}% · passes within +${PATTERN_DUTY_TOLERANCE_PP} points` + range };
  }
  const decisive = within(view.dutyPct);
  const title = `Dots too short to measure against the still dot: duty ≤ ${view.dutyPct.toFixed(1)}% · set ${set}%` +
    (decisive ? " · rules out long dots"
      : ` · the bound exceeds the set duty + ${PATTERN_DUTY_TOLERANCE_PP} points: it cannot rule out long dots, nor show them`) + range;
  return { text: "≤ " + view.dutyPct.toFixed(1) + "% / " + sig(set), mark: (decisive ? "ok" : "unknown") as ReadoutMark, muted: true, failed: false, title };
}
