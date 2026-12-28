// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Refused mirror targets per eye, as session telemetry: set when the planner
// refuses a follow, cleared by the next accepted one.

import { EYES, type Eye, type Pos } from "./eyes.js";
import type { PlannedMap } from "./motion-calibration.js";

export type MirrorRefusal = { fault: string; detail: string | null };
export type EyeRefusals = Record<Eye, MirrorRefusal | null>;

export const NO_REFUSALS: EyeRefusals = { L: null, R: null };

/** A planner refusal carries its fault name as `code`; any other error is described by its message. */
export function mirrorRefusal(error: unknown): MirrorRefusal {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string") return { fault: code, detail: null };
  return { fault: "Refused", detail: error instanceof Error ? error.message : String(error) };
}

/** A volts target stopped at the lane's edge (`edgeVolts` of its limits; unchanged when unknown). */
export function withinRange<P extends { x: number; y: number }>(p: P, edgeVolts: number | null | undefined): P {
  if (!edgeVolts) return p;
  const clamp = (v: number) => Math.max(-edgeVolts, Math.min(edgeVolts, v));
  return { ...p, x: clamp(p.x), y: clamp(p.y) };
}

/** The angle, degrees, by which an eye stops short of the target `asked` of it, from its `shortfall` in volts; null when it reaches it. */
export function shortBy(shortfall: Pos, asked: { volts: Pos } | { angles: Pos }, planned: PlannedMap): number | null {
  if (!shortfall.x && !shortfall.y) return null;
  const volts = "volts" in asked ? asked.volts : planned.volts(asked.angles);
  const to = "volts" in asked ? planned.angle(volts) : asked.angles;
  const at = planned.angle({ x: volts.x - shortfall.x, y: volts.y - shortfall.y });
  return Math.hypot(to.x - at.x, to.y - at.y) * 180 / Math.PI;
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
