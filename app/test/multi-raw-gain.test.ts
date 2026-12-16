// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { it, expect } from "vitest";
import { renderBayerRG12p } from "@modules/multi-fovea/raw-gain-kernel";

function mosaic(r: number, g: number, b: number) {
  const data = new Uint8Array(24);
  for (let i = 0; i < 8; i++) {
    const [a, c] = i % 4 < 2 ? [r, g] : [g, b];
    data.set([a, (a >> 8) | (c << 4), c >> 4], i * 3);
  }
  return data;
}

it("preserves Bayer colors and low bits while scaling about black without altering recorded samples", () => {
  const wire = mosaic(21, 19, 16);
  const before = wire.slice();
  const { rgba, level } = renderBayerRG12p({ data: wire.buffer, width: 4, height: 4,
    digitalGainDb: 48, blackLevelPct: 16 * 100 / 4095 });
  expect(Array.from(new Uint8Array(rgba))).toEqual(Array(16).fill([79, 48, 1, 255]).flat());
  expect(level).toBeCloseTo(5 / 4079, 6);
  expect(wire).toEqual(before);
});
