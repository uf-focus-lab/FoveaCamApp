// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { expect, it } from "vitest";
import { LedDetector } from "@modules/multi-fovea/auto-detect";

function wide(spot?: number, strip?: number) {
  const width = 320, height = 240, channels = 4;
  const pixels = new Uint8Array(width * height * channels);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const ix = (y * width + x) * channels;
    pixels[ix + 3] = 255;
    pixels[ix] = (x * 23 + y * 7) % 51;
    if (spot !== undefined && Math.hypot(x - spot, y - 45) <= 2) pixels[ix + 2] = 155;
    if (strip !== undefined && Math.abs(x - strip) < 56 && x % 7 !== 0 &&
        Math.abs(y - 172 - .5 * (x - strip)) < 1.8) pixels[ix + 1] = 255;
    if ((x === 75 && y === 73) || (x > 170 && x < 190 && y < 19)) pixels[ix] = 255;
  }
  return { data: pixels.buffer, width, height, channels };
}

it("confirms separate spot and broken strip signatures and ignores hot pixels and bright panels", () => {
  const detector = new LedDetector();
  expect(detector.update(wide(42, 136))).toEqual([]);
  const hits = detector.update(wide(42, 146));
  expect(hits).toHaveLength(2);
  expect(hits.find(h => h.kind === "ring")).toMatchObject({ x: 42, y: 45 });
  const strip = hits.find(h => h.kind === "strip")!;
  expect(strip.angleDeg).toBeCloseTo(26.56, 0);
  expect(Math.hypot(strip.x - 146, strip.y - 172)).toBeLessThan(1);
});

it("holds an emitter through blink gaps and expires it after sustained absence", () => {
  const detector = new LedDetector();
  detector.update(wide(40));
  const [spot] = detector.update(wide(50));
  expect(detector.update(wide())).toMatchObject([{ id: spot.id, missed: 1 }]);
  expect(detector.update(wide(70))).toMatchObject([{ id: spot.id, x: 70, missed: 0 }]);
  for (let i = 0; i < 4; i++) detector.update(wide());
  expect(detector.update(wide())).toEqual([]);
  detector.update(wide(70));
  expect(detector.update(wide(70))[0].id).not.toBe(spot.id);
});

it("retains a wide bloomed strip and compact spot among bright reflections", () => {
  const width = 640, height = 400, channels = 1;
  const pixels = new Uint8Array(width * height).fill(65);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    let value = 65;
    if (Math.abs(x - 365) <= 84) {
      if (Math.abs(y - 230) <= 15) value = 180;
      if (Math.abs(y - 230) <= 8) value = 255;
    }
    if (Math.hypot(x - 150, y - 230) <= 4) value = 235;
    if (Math.hypot((x - 480) / 11, (y - 50) / 8) <= 1) value = 255;
    if (Math.abs(x - 275) <= 16 && Math.abs(y - 32) <= 1) value = 167;
    pixels[y * width + x] = value;
  }
  const frame = { data: pixels.buffer, width, height, channels };
  const detector = new LedDetector();
  detector.update(frame);
  expect(detector.update(frame)).toMatchObject([
    { kind: "strip", x: 365, y: 230, angleDeg: 0 },
    { kind: "ring", x: 150, y: 230 },
  ]);
});
