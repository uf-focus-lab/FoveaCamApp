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
