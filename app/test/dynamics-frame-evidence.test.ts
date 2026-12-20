// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { expect, it } from "vitest";
import { FrameEvidence } from "@modules/calibrate-dynamics/frame-evidence";

it("retains the whole field and preserves one-pixel peaks above 8-bit precision", () => {
  const width = 961, height = 8;
  const frames = new FrameEvidence(width, height, 4095);
  const raw = new Uint16Array(width * height);
  raw[2 * width + 2] = 7;
  raw[width * height - 1] = 4095;
  frames.observeAlignment(raw);
  raw.fill(0);
  const image = frames.alignmentFrame()!;
  expect(image.shape).toEqual([3, 321]);
  expect(image.channels).toBe(1);
  expect(image[0]).toBeGreaterThan(0);
  expect(image.at(-1)).toBe(255);
});

it("keeps a real scan frame from the current batch and the brightest pixel across the sweep", () => {
  const evidence = new FrameEvidence(2, 2, 4095);
  evidence.observeAlignment(Uint16Array.of(0, 0, 4095, 0));
  expect(evidence.scanFrame()).toBeUndefined();
  evidence.beginSweep();

  evidence.observeScan(Uint16Array.of(4095, 0, 0, 0));
  evidence.observeScan(Uint16Array.of(0, 2000, 0, 0), 2000);
  const triggered = evidence.scanFrame()!;
  expect(Array.from(triggered)).toEqual([0, Math.round(255 * Math.sqrt(2000 / 4095)), 0, 0]);
  expect(Array.from(evidence.trailFrame()!)).toEqual([255, triggered[1], 0, 0]);
  expect(Array.from(evidence.alignmentFrame()!)).toEqual([0, 0, 255, 0]);

  evidence.beginBatch();
  expect(evidence.scanFrame()).toBeUndefined();
  evidence.observeScan(Uint16Array.of(0, 0, 0, 4095), 4095);
  expect(Array.from(evidence.scanFrame()!)).toEqual([0, 0, 0, 255]);
  expect(Array.from(evidence.trailFrame()!)).toEqual([255, triggered[1], 0, 255]);

  evidence.beginSweep();
  expect(evidence.trailFrame()).toBeUndefined();
  expect(evidence.scanFrame()).toBeUndefined();
  evidence.observeScan(Uint16Array.of(0, 0, 0, 0));
  expect(Array.from(evidence.trailFrame()!)).toEqual([0, 0, 0, 0]);
  expect(Array.from(triggered)).toEqual([0, Math.round(255 * Math.sqrt(2000 / 4095)), 0, 0]);
});

it("keeps a ring that lights much of its window in the plain picture, and cuts the noise to black", () => {
  const size = 120, evidence = new FrameEvidence(size, size, 4095);
  evidence.beginSweep({ x: 0, y: 0, width: size, height: size, outWidth: size, outHeight: size });
  let seed = 7;
  const noise = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  const ring = (x: number, y: number) => Math.abs(Math.hypot(x - size / 2, y - size / 2) - 40) < 8;
  for (let n = 0; n < 6; n++) {
    const raw = Uint16Array.from({ length: size * size }, (_, i) => 100 + Math.round(20 * noise()) +
      (ring(i % size, Math.floor(i / size)) ? 1500 : 0));
    evidence.observeScan(raw);
  }
  const lit = Array.from({ length: size * size }, (_, i) => ring(i % size, Math.floor(i / size)));
  expect(lit.filter(Boolean).length / lit.length).toBeGreaterThan(0.25);
  const plain = evidence.windowFrame(true)!;
  const on = Array.from(plain).filter((_, i) => lit[i]), off = Array.from(plain).filter((_, i) => !lit[i]);
  expect(Math.min(...on)).toBeGreaterThan(100);
  expect(Math.max(...off)).toBe(0);
});
