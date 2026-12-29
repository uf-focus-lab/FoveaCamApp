// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Refused mirror targets per eye, as session telemetry: set when the planner
// refuses a follow, cleared by the next accepted one.

import { EYES, type Eye, type Pos } from "./eyes.js";
import { steeredAngle, type PlannedMap } from "./motion-calibration.js";
import type { StatusView } from "./motion-status.js";

export type MirrorRefusal = { fault: string; detail: string | null };
export type EyeRefusals = Record<Eye, MirrorRefusal | null>;

export const NO_REFUSALS: EyeRefusals = { L: null, R: null };

/** A planner refusal carries its fault name as `code`; any other error is described by its message. */
export function mirrorRefusal(error: unknown): MirrorRefusal {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string") return { fault: code, detail: null };
  return { fault: "Refused", detail: error instanceof Error ? error.message : String(error) };
}

/** What a motion status refuses `eye`; one that names no eye refuses both. */
export const refusalOf = (status: StatusView | null, eye: Eye): MirrorRefusal | null =>
  status?.fault && (status.eye ?? eye) === eye ? { fault: status.fault, detail: null } : null;

/** A volts target stopped at the lane's edge (`edgeVolts` of its limits; unchanged when unknown). */
export function withinRange<P extends { x: number; y: number }>(p: P, edgeVolts: number | null | undefined): P {
  if (!edgeVolts) return p;
  const clamp = (v: number) => Math.max(-edgeVolts, Math.min(edgeVolts, v));
  return { ...p, x: clamp(p.x), y: clamp(p.y) };
}

/** A still target asked of one eye. */
export type Asked = { volts: Pos } | { angles: Pos };

/** Whether a `shortfall` leaves the eye off its target. */
export const isShort = ({ x, y }: Pos) => x !== 0 || y !== 0;

const askedVolts = (asked: Asked, planned: PlannedMap): Pos => ("volts" in asked ? asked.volts : planned.volts(asked.angles));

/** The volts an eye asked for `asked` is flown at, from its `shortfall`. */
export function flownVolts(shortfall: Pos, asked: Asked, planned: PlannedMap): Pos {
  const { x, y } = askedVolts(asked, planned);
  return { x: x - shortfall.x, y: y - shortfall.y };
}

/** The angle an eye asked for `asked` is flown at, from its `shortfall` in volts. */
export function flownAt(shortfall: Pos, asked: Asked, planned: PlannedMap): Pos {
  if ("angles" in asked && !isShort(shortfall)) return asked.angles;
  return planned.angle(flownVolts(shortfall, asked, planned));
}

/** Degrees; volts for a target in volts, which past the edge has no measured angle. */
export type Short = number | { volts: number };

/** By how much an eye stops short of the target `asked` of it, from its `shortfall` in volts; null when it reaches it.
 *  An asked angle is compared with the one the planner takes to the volts flown, so the difference goes to zero with the shortfall
 *  and nothing past the edge is converted to an angle. */
export function shortBy(shortfall: Pos, asked: Asked, planned: PlannedMap): Short | null {
  if (!isShort(shortfall)) return null;
  if ("volts" in asked) return { volts: Math.hypot(shortfall.x, shortfall.y) };
  const to = asked.angles, at = steeredAngle(planned, flownVolts(shortfall, asked, planned));
  return Math.hypot(to.x - at.x, to.y - at.y) * 180 / Math.PI;
}

/** How far each eye stops short of its still target; null: it reaches it, or has none. */
export type EyeShort = Record<Eye, Short | null>;

export const NO_SHORT: EyeShort = { L: null, R: null };

export const eyesShortBy = (shortfall: Record<Eye, Pos>, asked: Record<Eye, Asked>, planned: Record<Eye, PlannedMap>): EyeShort => ({
  L: shortBy(shortfall.L, asked.L, planned.L),
  R: shortBy(shortfall.R, asked.R, planned.R),
});

/** As it is shown; undefined for none, or less than that can show. */
export function shortText(short: Short | null): string | undefined {
  if (short === null) return undefined;
  const [by, unit] = typeof short === "number" ? [short, "°"] : [short.volts, " V"];
  return by < 0.01 ? undefined : `${by.toFixed(by < 1 ? 2 : 1)}${unit}`;
}

const eyesOf = (eye: Eye | "both"): readonly Eye[] => (eye === "both" ? EYES : [eye]);

/**
 * Tracks the refused eyes. `publish` receives every change; `firstRefusal`
 * runs only when an eye goes from accepted to refused, so a refused drag
 * reports once instead of per follow.
 */
export function eyeRefusals(
  publish: (refused: EyeRefusals) => void,
  firstRefusal: (refusal: MirrorRefusal) => void,
) {
  let current: EyeRefusals = NO_REFUSALS;
  const set = (next: EyeRefusals) => {
    if (next.L === current.L && next.R === current.R) return;
    current = next;
    publish(current);
  };
  return {
    get current(): EyeRefusals {
      return current;
    },
    refuse(eye: Eye | "both", error: unknown): void {
      const refusal = mirrorRefusal(error);
      const eyes = eyesOf(eye);
      const first = eyes.some((e) => !current[e]);
      const same = eyes.every((e) => current[e]?.fault === refusal.fault && current[e]?.detail === refusal.detail);
      if (!same) set({ ...current, ...Object.fromEntries(eyes.map((e) => [e, refusal])) });
      if (first) firstRefusal(refusal);
    },
    accept(eye: Eye | "both"): void {
      const eyes = eyesOf(eye);
      if (eyes.some((e) => current[e])) set({ ...current, ...Object.fromEntries(eyes.map((e) => [e, null])) });
    },
    reset(): void {
      set(NO_REFUSALS);
    },
  };
}
