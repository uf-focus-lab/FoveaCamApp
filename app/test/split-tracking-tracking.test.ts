// Split Tracking's tile geometry and default gains.

import { describe, expect, it } from "vitest";
import type { Rect } from "core/Geometry";
import {
  DEFAULT_TILE,
  MIN_TILE,
  MAX_TILE,
  DEFAULT_GAINS,
  tileRect,
} from "@modules/split-tracking/tracking";

// ---- constants ---------------------------------------------------------------

describe("split-tracking tunables", () => {
  it("exposes the pinned tile bounds", () => {
    expect(DEFAULT_TILE).toBe(512);
    expect(MIN_TILE).toBe(64);
    expect(MAX_TILE).toBe(1024);
    expect(MIN_TILE).toBeLessThan(DEFAULT_TILE);
    expect(DEFAULT_TILE).toBeLessThan(MAX_TILE);
  });

  it("DEFAULT_GAINS are safe & conservative (small, non-negative)", () => {
    expect(DEFAULT_GAINS.kp).toBeGreaterThan(0);
    expect(DEFAULT_GAINS.kp).toBeLessThanOrEqual(1); // gentle P
    expect(DEFAULT_GAINS.ki).toBeGreaterThanOrEqual(0);
    expect(DEFAULT_GAINS.ki).toBeLessThan(DEFAULT_GAINS.kp); // tiny I
    expect(DEFAULT_GAINS.kd).toBeGreaterThanOrEqual(0);
    expect(DEFAULT_GAINS.kd).toBeLessThan(DEFAULT_GAINS.kp); // small D
  });
});

// ---- tileRect ----------------------------------------------------------------

const FRAME = { width: 1920, height: 1080 };
const TILE = { w: 512, h: 512 };

function assertInside(r: Rect, frame: { width: number; height: number }) {
  expect(r.x).toBeGreaterThanOrEqual(0);
  expect(r.y).toBeGreaterThanOrEqual(0);
  expect(r.x + r.width).toBeLessThanOrEqual(frame.width);
  expect(r.y + r.height).toBeLessThanOrEqual(frame.height);
}

describe("tileRect", () => {
  it("centers a fully-interior tile on the target", () => {
    const r = tileRect({ x: 960, y: 540 }, TILE, FRAME);
    expect(r).toEqual({ x: 704, y: 284, width: 512, height: 512 });
    assertInside(r, FRAME);
  });

  it("shifts (not shrinks) at the LEFT edge", () => {
    const r = tileRect({ x: 10, y: 540 }, TILE, FRAME);
    expect(r).toEqual({ x: 0, y: 284, width: 512, height: 512 });
    assertInside(r, FRAME);
  });

  it("shifts (not shrinks) at the RIGHT edge", () => {
    const r = tileRect({ x: 1900, y: 540 }, TILE, FRAME);
    expect(r).toEqual({ x: 1920 - 512, y: 284, width: 512, height: 512 });
    assertInside(r, FRAME);
  });

  it("shifts (not shrinks) at the TOP edge", () => {
    const r = tileRect({ x: 960, y: 10 }, TILE, FRAME);
    expect(r).toEqual({ x: 704, y: 0, width: 512, height: 512 });
    assertInside(r, FRAME);
  });

  it("shifts (not shrinks) at the BOTTOM edge", () => {
    const r = tileRect({ x: 960, y: 1070 }, TILE, FRAME);
    expect(r).toEqual({ x: 704, y: 1080 - 512, width: 512, height: 512 });
    assertInside(r, FRAME);
  });

  it("clamps an OVERSIZE tile to the frame and centers it (origin 0)", () => {
    const small = { width: 400, height: 300 };
    const r = tileRect({ x: 999, y: -50 }, { w: 512, h: 512 }, small);
    expect(r).toEqual({ x: 0, y: 0, width: 400, height: 300 });
    assertInside(r, small);
  });

  it("rounds to integer pixels for fractional centers/tiles", () => {
    const r = tileRect({ x: 960.4, y: 540.6 }, { w: 513, h: 511 }, FRAME);
    for (const v of [r.x, r.y, r.width, r.height]) {
      expect(Number.isInteger(v)).toBe(true);
    }
    assertInside(r, FRAME);
  });
});
