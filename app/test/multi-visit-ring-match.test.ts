// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { expect, it } from "vitest";
import { matchStereo } from "@modules/multi-fovea/stereo-match";

const width = 960, height = 720;
function ringFrame(centers: { x: number; y: number }[], phase: number, gain: number, pulses = 20) {
  const frame = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = 4 * (y * width + x);
    const background = 38 + 18 * Math.sin(x / 122 + phase) + 14 * Math.cos(y / 79);
    frame.fill(background, i, i + 3);
  }
  for (const center of centers) for (let j = 0; j < pulses; j++) {
    const angle = phase + 2 * Math.PI * j / 20;
    const x = Math.round(center.x + 202 * Math.cos(angle));
    const y = Math.round(center.y + 196 * Math.sin(angle));
    const value = gain * (175 + 65 * (j % 3 === 0 ? 1 : 0));
    for (let v = -5; v <= 5; v++) for (let u = -5; u <= 5; u++) {
      if (u * u + v * v > 25) continue;
      const i = 4 * ((y + v) * width + x + u);
      frame.fill(value, i, i + 3);
    }
  }
  return frame.buffer;
}

it("matches whole displaced rings despite different pulse phase and contrast", () => {
  const left = ringFrame([{ x: 434, y: 338 }], 0, 1);
  const right = ringFrame([{ x: 507, y: 379 }], Math.PI / 20, .68);
  const match = matchStereo({ width, height, left, right, ring: true });
  expect(match?.score).toBeGreaterThan(.85);
  expect(Math.abs((match?.dx ?? 0) + 73)).toBeLessThan(5);
  expect(Math.abs((match?.dy ?? 0) + 41)).toBeLessThan(5);
});

it("rejects short arcs rather than treating one pulse or arc as the ring", () => {
  const left = ringFrame([{ x: 434, y: 338 }], 0, 1, 4);
  const right = ringFrame([{ x: 507, y: 379 }], Math.PI, .8, 4);
  expect(matchStereo({ width, height, left, right, ring: true })).toBeNull();
});
