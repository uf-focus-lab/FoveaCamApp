import { expect, test } from "vitest";
import { createLinearGridReader } from "@orchestrator/chip-grid-reader";
import { createRingKernel } from "@orchestrator/ring-kernel";
import { makeMat } from "@lib/mat";
import { createDecoderResultPacker, createDecoderResultUnpacker } from "@lib/decoder-transport";
import { chipGridCellFootprint, chipGridCellRegion } from "@lib/chip-grid-geometry";
import type { ChipGridReadout } from "@lib/chip-grid";

const width = 400,
  height = 416,
  periodNs = 20_000_000;
const bits = Array.from({ length: 13 }, (_, r) =>
  Array.from({ length: 16 }, (_, c) => (c * 41 + r * 11 + r * c * 7) % 19 < 9),
);
function exposure(normal: boolean, clip = 1, shift = 0) {
  const data = new Uint8Array(width * height).fill(10);
  for (let y = 52; y < 364; y++) {
    for (let c = 0; c < 16; c++) {
      const x = 80 + shift + 16 * c;
      const lit = bits[Math.floor((y - 52) / 24)][c] === normal;
      for (let j = -7; j <= 7; j++) {
        data[y * width + x + j] =
          c === 6 && Math.abs(j) < clip ? 255 : 10 + (lit ? Math.round(90 * Math.exp((-j * j) / 12)) : 0);
      }
    }
  }
  return { width, height, channels: 1, data };
}
function check(g: ChipGridReadout) {
  expect(g.aligned, g.reason).toBe(true);
  expect(g.rows.map((r) => r.confidences.map((v) => v > 0.5))).toEqual(bits);
}
const stamp = (seq: number) => ({ seq, deviceTimestamp: seq * periodNs, periodNs });

test("signed sampling finds an unframed buffer from a cold pair and owns the prior pixels", () => {
  const r = createLinearGridReader();
  const input = exposure(false);
  expect(r.readAlternating(input, stamp(1)).aligned).toBeFalsy();
  input.data.set(exposure(true).data);
  const g = r.readAlternating(input, stamp(2));
  check(g);
  expect(chipGridCellFootprint(g, 3, 6)).toHaveLength(4);
  expect(chipGridCellRegion(g, 3, 6)?.samplePixels?.length).toBeGreaterThan(10);
  check(r.readAlternating(exposure(false), stamp(3)));
  expect(r.readAlternating(exposure(false), stamp(5)).aligned).toBeFalsy();
  check(r.readAlternating(exposure(true), stamp(6)));
  expect(
    r.readAlternating(exposure(true), { ...stamp(7), deviceTimestamp: 8 * periodNs }).aligned,
  ).toBeFalsy();
  check(r.readAlternating(exposure(false), { ...stamp(8), deviceTimestamp: 9 * periodNs }));
});

test("alternating worker and replay agree through clipping, changed support and crop revisions", () => {
  const params = {
    enabled: true,
    roles: { L: { enabled: true, scanMode: "sawtooth", alternating: true, alternatingPeriodNs: periodNs } },
  };
  const live = createRingKernel(params),
    replay = createLinearGridReader();
  const pack = createDecoderResultPacker(),
    unpack = createDecoderResultUnpacker();
  try {
    for (let seq = 1; seq <= 8; seq++) {
      const frame = exposure(seq % 2 === 0, seq === 4 ? 7 : 1);
      const mat = makeMat(frame.data, [height, width], 1);
      const result = live.process({ L: { mat, ...stamp(seq) } })!;
      const transfer: ArrayBuffer[] = [];
      const value = unpack(structuredClone(pack(result.values, transfer), { transfer })).L as {
        grid: ChipGridReadout;
      };
      const expected = replay.readAlternating(frame, stamp(seq));
      expect(value.grid).toEqual(expected);
      if (seq > 1) expect(value.grid.rows[3].valid![6]).toBe(!(seq === 4 || seq === 5));
    }
    const mat = makeMat(exposure(false).data, [height, width], 1);
    const next = live.process({ L: { mat, ...stamp(9), originX: 1 } })!;
    expect((next.values.L as { grid: ChipGridReadout }).grid.aligned).toBeFalsy();
  } finally {
    live.dispose();
  }
});

test("static illumination has no signed grid and can never reuse a previous read", () => {
  const r = createLinearGridReader();
  r.readAlternating(exposure(false), stamp(1));
  check(r.readAlternating(exposure(true), stamp(2)));
  expect(r.readAlternating(exposure(true), stamp(3)).rows).toEqual([]);
});
