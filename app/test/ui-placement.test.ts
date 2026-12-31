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

  it("stands beside the middle column on the side where no other menu opens", () => {
    const pictures = [...row, box(372, 355, 356, 267)];
    const { left, top } = placeByTile(row[1]!, pictures, menu, viewport);
    expect({ left, top }).toEqual({ left: 88, top: 331 });
  });

  it("keeps clear of the actions under the middle picture", () => {
    const kept = [...row, box(372, 331, 356, 22)];
    expect(covers(placeByTile(row[1]!, kept, menu, viewport), menu, kept)).toBe(false);
  });

  it("touches the edge of its picture where the window ends just below", () => {
    const wide = box(10, 62, 736, 552), strip = box(12, 640, 80, 60);
    const at = placeByTile(wide, [wide, strip], { width: 272, height: 104 }, viewport);
    expect(at).toEqual({ left: 474, top: 612 });
  });

  it("goes above or beside a picture at the bottom", () => {
    const pictures = [box(400, 440, 356, 267)];
    expect(covers(placeByTile(pictures[0]!, pictures, menu, viewport), menu, pictures)).toBe(false);
  });

  it("covers the lower edge of its own picture before another camera's, in a low window", () => {
    const low = { width: 1200, height: 600 };
    const cameras = [box(8, 101, 389, 312), box(405, 101, 389, 312), box(803, 101, 389, 312)];
    for (const tile of cameras) {
      const at = placeByTile(tile, cameras, menu, low);
      expect(at).toEqual({ left: tile.left, top: 358 });
      expect(covers(at, menu, cameras.filter((other) => other !== tile))).toBe(false);
    }
  });

  it("stands a little aside of its tile for actions wider than it", () => {
    const tiles = [box(38, 60, 336, 252), box(382, 60, 336, 252), box(726, 60, 336, 252)], actions = box(350, 316, 400, 22);
    expect(placeByTile(tiles[1]!, [...tiles, actions], menu, viewport)).toEqual({ left: 66, top: 316 });
  });

  it("takes its least width where that fits the free ground beside a tall picture", () => {
    const tile = box(8, 40, 836, 647), at = placeByTile(tile, [tile], { width: 272, height: 162 }, viewport, 240);
    expect(at).toEqual({ left: 848, top: 554, width: 240 });
  });

  it("covers its own picture before an action", () => {
    const tile = box(0, 0, 400, 300), action = box(0, 304, 400, 22);
    const at = placeByTile(tile, [tile, action], menu, { width: 400, height: 330 });
    expect(covers(at, menu, [action])).toBe(false);
  });

  it("never goes to a free place away from its tile", () => {
    const tile = box(8, 40, 300, 540), next = box(312, 40, 300, 540);
    const at = placeByTile(tile, [tile, next], menu, { width: 1200, height: 600 });
    expect(at.left).toBeLessThan(tile.right);
    expect(covers(at, menu, [next])).toBe(false);
  });

  it("stays in the window when its picture fills it", () => {
    expect(placeByTile(box(0, 0, 1100, 720), [box(0, 0, 1100, 720)], menu, viewport)).toEqual({ left: 4, top: 478 });
  });
});
