import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  cornerMarkerId, DEFAULT_DISPLAY, displayPitch, layoutTarget, markerBit, markerCorners, markerRole,
  MIN_DOT_PX, targetFault, targetMm, targetSvg, type TargetSpec,
} from "@lib/target-pattern";
import { MARKER_PATTERNS } from "@lib/marker-patterns.generated";

const WIDE_RAD = 1 / 3200, FOVEA_RAD = 1 / 28800;
const spec = (distanceMm: number, more: Partial<TargetSpec> = {}): TargetSpec =>
  ({ ...DEFAULT_DISPLAY, scale: "display", distanceMm, revision: 3, ...more });
const placements = [1500, 3000];

describe("layoutTarget", () => {
  it.each(placements)("names every dot and marker once, on whole pixels inside the panel: %d mm", d => {
    const l = layoutTarget(spec(d));
    expect(new Set(l.dots.map(p => p.id)).size).toBe(l.dots.length);
    expect(new Set(l.markers.map(p => p.id)).size).toBe(l.markers.length);
    const half = Math.max(l.dot / 2, 4 * l.module);
    for (const [list, r] of [[l.dots, l.dot / 2], [l.markers, half]] as const)
      for (const { u, v } of list) {
        expect(Number.isInteger(u) && Number.isInteger(v)).toBe(true);
        expect(Math.min(u, v, l.width - u, l.height - v)).toBeGreaterThanOrEqual(r);
      }
    for (const { id, u, v } of l.dots) {
      expect(u - l.dots[0]!.u + l.dots[0]!.id * l.cell).toBe((id % l.columns) * l.cell);
      expect((v - l.dots[0]!.v) / l.cell).toBe(Math.floor(id / l.columns));
    }
  });

  it.each(placements)("keeps a dot's diameter between a dot and any marker's frame: %d mm", d => {
    const l = layoutTarget(spec(d));
    const gaps = l.markers.flatMap(m => l.dots.map(p => Math.max(Math.abs(p.u - m.u), Math.abs(p.v - m.v)) - 4 * l.module - l.dot / 2));
    expect(gaps.reduce((a, b) => Math.min(a, b))).toBeGreaterThanOrEqual(l.dot);
  });

  it.each(placements)("draws dots of 15 display, 4.5 wide and 40 fovea pixels or more: %d mm", d => {
    const l = layoutTarget(spec(d)), rad = (l.dot * l.pitchMm) / d;
    expect(l.dot).toBeGreaterThanOrEqual(15);
    expect(rad / WIDE_RAD).toBeGreaterThanOrEqual(4.5);
    expect(rad / FOVEA_RAD).toBeGreaterThanOrEqual(40);
    expect((l.module * l.pitchMm) / d / WIDE_RAD).toBeGreaterThanOrEqual(4);
  });

  it.each(placements)("covers the panel and puts a whole marker in every fovea frame on it: %d mm", d => {
    const l = layoutTarget(spec(d));
    expect((l.columns * l.cell) / l.width).toBeGreaterThan(0.97);
    expect((l.rows * l.cell) / l.height).toBeGreaterThan(0.95);
    const half = { u: (720 * FOVEA_RAD * d) / l.pitchMm, v: (540 * FOVEA_RAD * d) / l.pitchMm };
    let dots = Infinity;
    for (let u = half.u; u <= l.width - half.u; u += l.cell / 2)
      for (let v = half.v; v <= l.height - half.v; v += l.cell / 2) {
        const sees = (r: number) => (p: { u: number; v: number }) => Math.abs(p.u - u) + r <= half.u && Math.abs(p.v - v) + r <= half.v;
        expect(l.markers.some(sees(3 * l.module)), `${u} ${v}`).toBe(true);
        dots = Math.min(dots, l.dots.filter(sees(l.dot / 2)).length);
      }
    expect(dots).toBeGreaterThanOrEqual(60);
  });

  it("the four corner markers carry the revision", () => {
    const l = layoutTarget(spec(3000, { revision: 9 }));
    const corners = l.markers.map(m => ({ m, role: markerRole(m.id) })).filter(x => x.role);
    expect(corners.map(x => x.role!.revision)).toEqual([9, 9, 9, 9]);
    const at = (corner: number) => corners.find(x => x.role!.corner === corner)!.m;
    expect([at(0).u < at(1).u, at(1).v < at(2).v, at(2).u > at(3).u, at(3).v > at(0).v]).toEqual([true, true, true, true]);
    expect(cornerMarkerId(9, 2)).toBe(at(2).id);
  });

  it("keeps to the codes of the dictionary on a large panel", () => {
    const l = layoutTarget(spec(900, { width: 7680, height: 4320, pitchMm: displayPitch(7680, 4320, 32) }));
    expect(l.markers.length).toBeLessThanOrEqual(190);
    expect(l.markers.length).toBeGreaterThan(150);
    expect(new Set(l.markers.map(m => m.id)).size).toBe(l.markers.length);
  });

  it("names what a display cannot show", () => {
    expect(targetFault(spec(1500, { width: 1920, height: 1080, pitchMm: 0.6 }))).toBe("pixels_coarse");
    expect(targetFault(spec(12000))).toBe("panel_small");
    expect(() => layoutTarget(spec(12000))).toThrow("panel_small");
    expect(MIN_DOT_PX).toBe(6);
  });

  it("matches the layouts the numpy oracles read", () => {
    const { layouts } = JSON.parse(readFileSync(new URL("./fixtures/target-pattern.json", import.meta.url), "utf8"));
    for (const { dots, markers, ...rest } of layouts) {
      const l = layoutTarget(rest);
      expect(l).toMatchObject(rest);
      expect(l.dots.map(p => [p.id, p.u, p.v])).toEqual(dots);
      expect(l.markers.map(p => [p.id, p.u, p.v])).toEqual(markers);
    }
  });
});

it("draws the detector's own bits", () => {
  MARKER_PATTERNS["4X4_50"]!.forEach((rows, id) => rows.forEach((row, r) => row.forEach((bit, c) => expect(markerBit(id, r, c)).toBe(bit === 1))));
});

it("measures from the panel's center", () => {
  const l = layoutTarget(spec(3000));
  expect(targetMm(l, { u: 1920, v: 1080 })).toEqual({ x: 0, y: 0 });
  expect(targetMm(l, { u: 0, v: 1080 }).x).toBeCloseTo(-1920 * l.pitchMm, 9);
  expect(markerCorners(l, l.markers[0]!)[2]!.u - l.markers[0]!.u).toBe(3 * l.module);
});

it("draws the same pattern in display pixels and in TeleCanvas millimetres", () => {
  const l = layoutTarget(spec(3000)), px = targetSvg(l), mm = targetSvg(l, { unitPerPx: 0.25 });
  expect(px.match(/<circle/g)).toHaveLength(l.dots.length);
  expect(mm).toContain("scale(0.25) translate(-1920 -1080)");
  expect(mm.replace(/ transform="[^"]*"/, "")).toBe(px);
});
