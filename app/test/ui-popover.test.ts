import { describe, expect, it } from "vitest";
import { placeBelow } from "@src/ui/placement";

const viewport = { width: 800, height: 600 };
const panel = { width: 200, height: 100 };

describe("popover placement", () => {
  it("opens below the anchor, start-aligned", () => {
    expect(placeBelow({ left: 100, top: 40, right: 124, bottom: 64 }, panel, viewport)).toEqual({ left: 100, top: 68 });
  });

  it("flips above when there is no room below", () => {
    expect(placeBelow({ left: 100, top: 540, right: 124, bottom: 564 }, panel, viewport)).toEqual({ left: 100, top: 436 });
  });

  it("stays inside the viewport at the right edge", () => {
    expect(placeBelow({ left: 780, top: 40, right: 800, bottom: 64 }, panel, viewport).left).toBe(596);
  });

  it("pins to the bottom margin when neither side fits", () => {
    expect(placeBelow({ left: 0, top: 50, right: 24, bottom: 560 }, panel, viewport)).toEqual({ left: 4, top: 496 });
  });
});
