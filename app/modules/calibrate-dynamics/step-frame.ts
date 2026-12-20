// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { payloadToMat, type Session } from "@lib/orchestrator/client";
import type { Mat } from "core/Vision";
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
/** The i-th verification rate's stroke dash: solid, long dash, then dots. */
export const RATE_DASH = ["none", "7 3", "1.5 3", "4 2 1 2"] as const;
export const rateDash = (i: number) => RATE_DASH[Math.min(Math.max(0, i), RATE_DASH.length - 1)];

/** Share of pixels left below black and above white by `stretched`. */
const STRETCH_FLOOR = 0.5, STRETCH_TOP = 0.997;
/** A copy of an 8-bit picture stretched from its own median to its own
 *  99.7th percentile, so faint light fills the display range. */
export function stretched<T extends Mat<Uint8Array> | null>(mat: T): T {
  if (!mat || !mat.length) return mat;
  const counts = new Uint32Array(256);
  for (let i = 0; i < mat.length; i++) counts[mat[i]]++;
  const level = (share: number) => {
    const goal = share * mat.length;
    let seen = 0;
    for (let v = 0; v < 256; v++) if ((seen += counts[v]) >= goal) return v;
    return 255;
  };
  const floor = level(STRETCH_FLOOR), top = Math.max(floor + 1, level(STRETCH_TOP));
  const lut = new Uint8Array(256);
  for (let v = 0; v < 256; v++) lut[v] = Math.round(255 * Math.min(1, Math.max(0, (v - floor) / (top - floor))));
  const out = new Uint8Array(mat.length);
  for (let i = 0; i < mat.length; i++) out[i] = lut[mat[i]];
  return Object.assign(out, { shape: mat.shape, channels: mat.channels }) as unknown as T;
}

/** A signed readout: always shows its sign. */
export const signed = (value: number, digits: number) => (value >= 0 ? "+" : "−") + Math.abs(value).toFixed(digits);
