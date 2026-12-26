// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { describe, expect, it } from "vitest";
import { popupBounds, reopens, validSize } from "../electron/popup-placement";

const size = { width: 620, height: 520 }, area = { x: 0, y: 25, width: 1440, height: 875 };

describe("a popup window's place", () => {
  it("centres under its anchor", () => {
    expect(popupBounds({ x: 700, y: 140 }, size, area)).toEqual({ x: 390, y: 140, ...size });
  });

  it("stays whole on the display of its anchor, left of the main one too", () => {
    expect(popupBounds({ x: 1430, y: 800 }, size, area)).toEqual({ x: 812, y: 372, ...size });
    const left = { x: -1920, y: 0, width: 1920, height: 1080 };
    expect(popupBounds({ x: -30, y: 40 }, size, left)).toEqual({ x: -628, y: 40, ...size });
    expect(popupBounds({ x: 100, y: 30 }, { width: 4000, height: 4000 }, area)).toEqual({ x: 8, y: 33, width: 1424, height: 859 });
  });

  it("lets the click that closed it only close it", () => {
    expect([reopens(1000, 1100), reopens(1000, 1300), reopens(-Infinity, 0)]).toEqual([false, true, true]);
  });

  it("takes a stored size only when it is one", () => {
    expect(validSize(size)).toEqual(size);
    expect([null, {}, { width: 0, height: 5 }, { width: "9", height: 5 }].map(validSize)).toEqual([null, null, null, null]);
  });
});
