// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { payloadToMat, type Session } from "@lib/orchestrator/client";
import type { calibrateDynamics } from "./contract";

export type DynamicsSession = Session<typeof calibrateDynamics>;

/** A step's published image from this run, or null. */
export function stepFrame(session: DynamicsSession, name: string) {
  const payload = session.frame(name).payload.value;
  return payload && (payload.meta?.tCapture ?? 0) >= session.telemetry.preparedAt ? payloadToMat(payload) : null;
}

export const EYE_NAME = { L: "Left", R: "Right", C: "Wide" } as const;
export const EYE_COLOR = { L: "var(--role-l)", R: "var(--role-r)", C: "var(--role-c)" } as const;
export const AXIS_COLOR = {
  L: { x: "var(--role-l)", y: "color-mix(in srgb, var(--role-l) 55%, white)" },
  R: { x: "var(--role-r)", y: "color-mix(in srgb, var(--role-r) 55%, white)" },
} as const;
/** The i-th of n verification rates, light (low) to dark (high). */
export const rateColor = (i: number, n: number) =>
  `color-mix(in srgb, var(--accent-bright) ${n > 1 ? Math.round(40 + 60 * i / (n - 1)) : 100}%, white)`;

/** A signed readout: always shows its sign. */
export const signed = (value: number, digits: number) => (value >= 0 ? "+" : "−") + Math.abs(value).toFixed(digits);
