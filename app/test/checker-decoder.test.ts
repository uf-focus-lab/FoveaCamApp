// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// Licensed under the MIT license.

import { describe, expect, it } from "vitest";
import type { CheckerTrajectory } from "@lib/checker-decoder";
import { createCheckerReader } from "@orchestrator/checker-kernel";

function frame({
  rowPitch = 17,
  columnPitch = 24,
  angle = 0.2,
  offset = 0,
  fullGrid = false,
  partial = false,
  warp = true,
} = {}) {
  const width = 540, height = 440;
  const data = new Uint8Array(width * height).fill(11);
  const trajectory: CheckerTrajectory = {
    scanAxis: { x: -Math.sin(angle), y: Math.cos(angle) },
    stripAxis: { x: Math.cos(angle), y: Math.sin(angle) },
    rows: 14, columns: 16,
  };
  const centers: { x: number; y: number }[] = [];
  const strip = trajectory.stripAxis!;
  const scan = trajectory.scanAxis;
  for (let r = 0; r < 14; r++) {
    for (let c = 0; c < 16; c++) {
      if (!fullGrid && (r + c) % 2) continue;
      const along = (r - 6.5) * rowPitch;
      const across = (c - 7.5) * columnPitch;
      const x = (partial ? 140 : 270) + across * strip.x + along * scan.x + offset +
        (warp ? 0.021 * (r - 7) ** 2 : 0);
      const y = 220 + across * strip.y + along * scan.y +
        (warp ? 0.043 * (c - 8) ** 2 : 0);
      if (x < 0 || y < 0 || x >= width || y >= height) continue;
      centers.push({ x, y });
      for (let py = Math.max(0, Math.floor(y - 9)); py < Math.min(height, Math.ceil(y + 9)); py++) {
        for (let px = Math.max(0, Math.floor(x - 9)); px < Math.min(width, Math.ceil(x + 9)); px++) {
          const radial = ((px - x) / 2.6) ** 2 + ((py - y) / 1.5) ** 2;
          data[py * width + px] = Math.round(11 + 195 * Math.exp(-radial / 2));
        }
      }
    }
  }
  return { image: { data, width, height, channels: 1 }, trajectory, centers };
}

const stamp = (seq = 1, originX = 0) => ({ originX, originY: 0, seq, seqExact: String(seq) });

describe("MirrorLink checker decoder", () => {
  it("uses the scan and strip priors to recover logical parity under rotation and local deformation", () => {
    const { image, trajectory, centers } = frame({ angle: 0.71 });
    const read = createCheckerReader().read(image, { contextId: "L/a", trajectory }, stamp());
    expect(read.ok).toBe(true);
    expect(read.cells).toHaveLength(112);
    expect(read.pitch?.row).toBeCloseTo(17, 0);
    expect(read.pitch?.column).toBeCloseTo(24, 0);
    expect(new Set(read.cells.map(c => (c.row + c.column) % 2)).size).toBe(1);
    expect(Math.max(...read.cells.map(c => c.row))).toBe(13);
    expect(Math.max(...read.cells.map(c => c.column))).toBe(15);
    expect(read.cells.filter(c => c.polygon.length === 6)).toHaveLength(112);
    for (const { center } of read.cells) {
      expect(centers.some(p => Math.hypot(p.x - center.x, p.y - center.y) < 0.2)).toBe(true);
    }
  });

  it("rejects a densely filled scan-aligned rectangular grid", () => {
    const { image, trajectory } = frame({ fullGrid: true, warp: false });
    const read = createCheckerReader().read(image, { contextId: "L/a", trajectory }, stamp());
    expect(read).toMatchObject({ ok: false, reason: "no scan-aligned lattice", cells: [] });
  });

  it("reports the selected raw-intensity cross sections and crop from the result frame", () => {
    const { image, trajectory } = frame();
    const reader = createCheckerReader();
    const options = { contextId: "L/a", trajectory, selectedCell: { row: 6, column: 6 } };
    const read = reader.read(image, options, stamp(456, 18));
    expect(read.source).toMatchObject({ contextId: "L/a", seq: 456, seqExact: "456", originX: 18 });
    const detail = read.selected!;
    expect(detail).toMatchObject({ row: 6, column: 6 });
    const { x, y, width, height, pixels } = detail.crop;
    expect(pixels).toHaveLength(width * height);
    expect(pixels.subarray(0, width)).toEqual(image.data.subarray(y * image.width + x, y * image.width + x + width));
    const xCenter = detail.xProfile.find(p => p.offset === 0)!.intensity;
    const yCenter = detail.yProfile.find(p => p.offset === 0)!.intensity;
    expect(xCenter).toBeGreaterThan(180);
    expect(xCenter).toBe(yCenter);
    expect(detail.xProfile.filter(p => p.intensity > 100).length).toBeGreaterThan(
      detail.yProfile.filter(p => p.intensity > 100).length,
    );
  });

  it("keeps visible chips on partial fields and invalidates indices on abrupt changes and contexts", () => {
    const start = frame({ partial: true });
    const reader = createCheckerReader();
    const options = { contextId: "L/a", trajectory: start.trajectory };
    const first = reader.read(start.image, options, stamp());
    expect(first.ok).toBe(true);
    expect(first.cells.length).toBeGreaterThanOrEqual(start.centers.length - 2);
    expect(reader.read(start.image, options, stamp(2)).source.layoutId).toBe(first.source.layoutId);

    const jump = frame({ partial: true, columnPitch: 29, rowPitch: 23, offset: 35 });
    const moved = reader.read(jump.image, options, stamp(3));
    expect(moved.ok).toBe(true);
    expect(moved.pitch?.row).toBeCloseTo(23, 0);
    expect(moved.source.layoutId).toBeGreaterThan(first.source.layoutId);
    const recontextualized = reader.read(jump.image, { ...options, contextId: "L/b" }, stamp(4));
    expect(recontextualized.source.layoutId).toBeGreaterThan(moved.source.layoutId);
    expect(recontextualized.source.contextId).toBe("L/b");
  });
});

it("finds newly visible checker spots without waiting for the full-grid refresh", () => {
  const { image, trajectory } = frame({ angle: 0, warp: false });
  const initialData = image.data.slice();
  initialData.fill(11, 300 * image.width);
  const reader = createCheckerReader();
  const options = { contextId: "L/spot-audit", trajectory };
  const initial = reader.read({ ...image, data: initialData }, options, stamp());
  expect(initial.ok).toBe(true);
  expect(initial.cells.length).toBeLessThan(112);

  let next = initial;
  for (let seq = 2; seq <= 5; seq++) next = reader.read(image, options, stamp(seq));
  expect(next.cells).toHaveLength(112);
  expect(next.source.layoutId).toBe(initial.source.layoutId);
});

it("uses the supported reflected prior and refuses a scan/strip ambiguity", () => {
  const actual = frame({ angle: .4, warp: false });
  const reflected = ({ x, y }: { x: number; y: number }) => ({ x, y: -y });
  const primary = { scanAxis: reflected(actual.trajectory.scanAxis), stripAxis: reflected(actual.trajectory.stripAxis!) };
  const result = createCheckerReader().read(actual.image, {
    contextId: "L/mixed-flip", trajectory: primary, trajectoryAlternates: [actual.trajectory],
  }, stamp());
  expect(result.cells).toHaveLength(112);
  expect(result.pitch!.row).toBeCloseTo(17, 0);
  expect(result.pitch!.column).toBeCloseTo(24, 0);

  const symmetric = frame({ angle: Math.PI / 4, rowPitch: 24, columnPitch: 24, warp: false });
  const direction = { scanAxis: symmetric.trajectory.scanAxis, stripAxis: symmetric.trajectory.stripAxis };
  const other = { scanAxis: reflected(direction.scanAxis), stripAxis: reflected(direction.stripAxis!) };
  const unresolved = createCheckerReader().read(symmetric.image, {
    contextId: "L/symmetric-flip", trajectory: other, trajectoryAlternates: [direction],
  }, stamp());
  expect(unresolved).toMatchObject({ ok: false, reason: "no scan-aligned lattice", cells: [] });
});

it("invalidates a selection after a whole-period relocation with overlapping spots", () => {
  const source = frame({ angle: 0, warp: false });
  const moved = frame({ angle: 0, warp: false, offset: 48 });
  const reader = createCheckerReader();
  const opts = { contextId: "L/translation", trajectory: source.trajectory, selectedCell: { row: 6, column: 6 } };
  const initial = reader.read(source.image, opts, stamp());
  expect(initial.selected).toBeDefined();
  const next = reader.read(moved.image, { ...opts, selectedLayoutId: initial.source.layoutId }, stamp(2));
  expect(next.ok).toBe(true);
  expect(next.source.layoutId).toBeGreaterThan(initial.source.layoutId);
  expect(next.selected).toBeUndefined();
});
