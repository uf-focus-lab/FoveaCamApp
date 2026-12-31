import { describe, expect, it } from "vitest";
import { placeByTile, type Box } from "@src/ui/placement";

const box = (left: number, top: number, width: number, height: number): Box => ({ left, top, right: left + width, bottom: top + height });
const menu = { width: 280, height: 238 };
const covers = ({ left, top }: { left: number; top: number }, panel: { width: number; height: number }, pictures: Box[]) =>
  pictures.some((p) => left < p.right && left + panel.width > p.left && top < p.bottom && top + panel.height > p.top);

describe("the menu of a tile", () => {
  const viewport = { width: 1100, height: 720 };
  const row = [box(8, 60, 356, 267), box(372, 60, 356, 267), box(736, 60, 356, 267)];

  it("stands under its picture, start-aligned", () => {
    for (const tile of row) expect(placeByTile(tile, row, menu, viewport)).toEqual({ left: tile.left, top: 331 });
  });

  it("covers no picture beside a second one under the middle", () => {
    const pictures = [...row, box(372, 355, 356, 267)];
    for (const tile of pictures) expect(covers(placeByTile(tile, pictures, menu, viewport), menu, pictures)).toBe(false);
  });

  it("goes above or beside a picture at the bottom", () => {
    const pictures = [box(400, 440, 356, 267)];
    expect(covers(placeByTile(pictures[0]!, pictures, menu, viewport), menu, pictures)).toBe(false);
  });

  it("takes a neighbour's edge before its own picture, and stays in the window", () => {
    const pictures = [box(0, 0, 400, 300), box(400, 0, 400, 300)];
    const small = { width: 800, height: 320 };
    const at = placeByTile(pictures[0]!, pictures, menu, small);
    expect(at.left + menu.width).toBeGreaterThan(400);
    expect(at.top + menu.height).toBeLessThanOrEqual(small.height);
  });

  it("stays in the window when its picture fills it", () => {
    expect(placeByTile(box(0, 0, 1100, 720), [box(0, 0, 1100, 720)], menu, viewport)).toEqual({ left: 4, top: 478 });
  });
});
