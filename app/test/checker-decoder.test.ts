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

  it.each([[10, 46], [8, 46], [15, 46], [46, 10]])("reads a lattice of %i px rows and %i px columns", (rowPitch, columnPitch) => {
    const { image, trajectory, centers } = frame({ rowPitch, columnPitch, angle: 0, warp: false });
    const read = createCheckerReader().read(image, { contextId: "L/a", trajectory: { ...trajectory, columns: 64, rows: 64 } }, stamp());
    expect(read.ok).toBe(true);
    expect(read.cells.length).toBeGreaterThanOrEqual(centers.length * .9);
    expect(read.pitch?.row).toBeCloseTo(rowPitch, 0);
    expect(read.pitch?.column).toBeCloseTo(columnPitch, 0);
  });

  it("rejects a densely filled scan-aligned rectangular grid", () => {
    const { image, trajectory } = frame({ fullGrid: true, warp: false });
    const read = createCheckerReader().read(image, { contextId: "L/a", trajectory }, stamp());
    expect(read).toMatchObject({ ok: false, reason: "no scan-aligned lattice", cells: [] });
  });

  it.each([1, 2, 3, 4, 5, 6, 7, 8])("reads no lattice in random dots or in a lattice of jittered spots, seed %i", seed => {
    let state = seed * 7919;
    const random = () => (state = (state * 48271) % 2147483647) / 2147483647;
    const read = (centers: { x: number; y: number }[]) => {
      const width = 540, height = 440, data = new Uint8Array(width * height).fill(11);
      for (const { x, y } of centers)
        for (let py = Math.max(0, Math.floor(y - 6)); py < Math.min(height, y + 6); py++)
          for (let px = Math.max(0, Math.floor(x - 6)); px < Math.min(width, x + 6); px++) {
            const i = py * width + px;
            data[i] = Math.max(data[i]!, Math.round(11 + 195 * Math.exp(-(((px - x) / 1.6) ** 2 + ((py - y) / 1.5) ** 2) / 2)));
          }
      return createCheckerReader().read({ data, width, height, channels: 1 }, { contextId: "L/a", trajectory: { scanAxis: { x: 0, y: 1 } } }, stamp());
    };
    for (const count of [60, 250, 700])
      expect(read(Array.from({ length: count }, () => ({ x: random() * 540, y: random() * 440 })))).toMatchObject({ ok: false, cells: [] });
    // Each spot anywhere within its own cell: the density of a lattice, no row or column.
    for (const [rowPitch, columnPitch] of [[17, 24], [10, 46], [46, 10]] as const) {
      const centers = [];
      for (let r = 0; r * rowPitch < 440; r++)
        for (let c = r % 2; c * columnPitch < 540; c += 2)
          centers.push({ x: (c + 2 * (random() - .5)) * columnPitch, y: (r + 2 * (random() - .5)) * rowPitch });
      expect(read(centers)).toMatchObject({ ok: false, cells: [] });
    }
  });

  it("stamps the result with the frame's context and origin", () => {
    const { image, trajectory } = frame();
    const read = createCheckerReader().read(image, { contextId: "L/a", trajectory }, stamp(456, 18));
    expect(read.source).toMatchObject({ contextId: "L/a", seq: 456, seqExact: "456", originX: 18 });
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

it("starts a new layout after a whole-period relocation with overlapping spots", () => {
  const source = frame({ angle: 0, warp: false });
  const moved = frame({ angle: 0, warp: false, offset: 48 });
  const reader = createCheckerReader();
  const opts = { contextId: "L/translation", trajectory: source.trajectory };
  const initial = reader.read(source.image, opts, stamp());
  expect(initial.ok).toBe(true);
  const next = reader.read(moved.image, opts, stamp(2));
  expect(next.ok).toBe(true);
  expect(next.source.layoutId).toBeGreaterThan(initial.source.layoutId);
});
