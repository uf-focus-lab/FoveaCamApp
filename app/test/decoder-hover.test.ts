import { describe, expect, it } from "vitest";
import { decoderCellAt } from "@modules/mirror-link/decoder-hover";
const rows = [
  { confidences: [.1, .9, .5], valid: [true, false, true], pitches: [], minChipPx: 1, quality: 1 },
  { confidences: [.8], pitches: [], minChipPx: 1, quality: 1 },
];
describe("decoder matrix hit testing", () => {
  it("maps canvas coordinates to the same matrix cells at different square-cell scales", () => {
    for (const cellSize of [6, 12, 100.25]) {
      expect(decoderCellAt(rows, 3, 2.5 * cellSize, .5 * cellSize, 3 * cellSize, 2 * cellSize))
        .toEqual({ row: 0, column: 2 });
      expect(decoderCellAt(rows, 3, .5 * cellSize, 1.5 * cellSize, 3 * cellSize, 2 * cellSize))
        .toEqual({ row: 1, column: 0 });
    }
  });
  it("excludes cells without visible geometry, ragged tails, edges and empty bounds", () => {
    for (const [x, y, w, h] of [[150,25,300,100], [250,75,300,100], [-1,25,300,100], [300,25,300,100], [25,100,300,100], [0,0,0,0]])
      expect(decoderCellAt(rows, 3, x, y, w, h)).toBeNull();
  });
  it("keeps partially visible cells inspectable below the confidence threshold", () => {
    const partial = [{ ...rows[0], valid: [false, false, false], visibleFractions: [.2, .5, 0] }];
    expect(decoderCellAt(partial, 3, 50, 25, 300, 50)).toEqual({ row: 0, column: 0 });
    expect(decoderCellAt(partial, 3, 150, 25, 300, 50)).toEqual({ row: 0, column: 1 });
    expect(decoderCellAt(partial, 3, 250, 25, 300, 50)).toBeNull();
  });
});
