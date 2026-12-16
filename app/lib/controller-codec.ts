// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Pure DAC / voltage math for the MEMS mirror controller, shared by the renderer
// `Controller.vue` and the orchestrator controller. Dependency-free (own tiny
// `clamp`) so it loads in any process — no Vue/Electron.

export const BASELINE_LPF_HZ = 120;
export type Pos = { x: number; y: number };

export const origin: { left: Pos; right: Pos } = {
  left: { x: 0, y: 0 },
  right: { x: 0, y: 0 },
};

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

export function volt2dac(volt: number): number {
  if (!Number.isFinite(volt)) throw new RangeError(`Mirror voltage must be finite (got ${volt})`);
  return clamp((65535 * volt) / 200, 0, 65535) | 0;
}

export function dac2volt(dac: number): number {
  return (200 * dac) / 65535;
}

function ch(volt: number, bias: number, dv: number): [number, number] {
  if (!Number.isFinite(volt)) throw new RangeError(`Mirror voltage must be finite (got ${volt})`);
  const rail = Math.min(dv, bias, 200 - bias);
  const v = clamp(volt / 2, -rail, rail);
  return [volt2dac(bias + v), volt2dac(bias - v)];
}

export function channels(
  pos: Pos,
  bias: number,
  dv: number,
): [number, number, number, number] {
  if (!Number.isFinite(bias) || bias < 0 || bias > 200 || !Number.isFinite(dv) || dv < 0)
    throw new RangeError("Invalid mirror voltage envelope");
  const { x, y } = pos;
  return [...ch(x, bias, dv / 2), ...ch(y, bias, dv / 2)];
}
