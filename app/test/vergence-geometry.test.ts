import { describe, expect, it } from "vitest";
import { clampToFrame, matchGeometry, measuredZoom, resolveZoom } from "@lib/vergence/geometry";
import { foveaTileSize, matchMagnification } from "@lib/vergence/vergence";

const wide = { width: 1440, height: 1080 };
const fovea = { width: 720, height: 540 };
const expand = { x: 3, y: 1.5 };

describe("resolveZoom", () => {
  it("knob > override > measured > 1, with the winning tier", () => {
    expect(resolveZoom({ knob: 9, override: 5, measured: 8.7 })).toEqual({ zoom: 9, tier: "knob" });
    expect(resolveZoom({ knob: 0, override: 5, measured: 8.7 })).toEqual({ zoom: 5, tier: "override" });
    expect(resolveZoom({ knob: 0, override: null, measured: 8.7 })).toEqual({ zoom: 8.7, tier: "measured" });
    expect(resolveZoom({ knob: 0, override: null, measured: null })).toEqual({ zoom: 1, tier: "none" });
    expect(resolveZoom({ override: 6 })).toEqual({ zoom: 6, tier: "override" });
  });

  it("a degenerate value falls through to the next tier", () => {
    for (const bad of [0, -3, NaN, Infinity]) {
      expect(resolveZoom({ knob: bad, measured: 8.7 }).tier).toBe("measured");
      expect(resolveZoom({ override: bad, measured: 8.7 }).tier).toBe("measured");
      expect(resolveZoom({ measured: bad }).tier).toBe("none");
    }
  });

  it("matches matchMagnification on every tier combination", () => {
    const values = [null, 0, -1, NaN, Infinity, 1, 5, 8.7];
    for (const measured of values) for (const knob of [0, -2, NaN, 9]) for (const override of values) {
      expect(resolveZoom({ knob, override, measured }).zoom).toBe(matchMagnification(measured, knob, override));
    }
  });
});

describe("measuredZoom", () => {
  it("averages both eyes, falls back to one eye, else null", () => {
    expect(measuredZoom({ L: 8, R: 10 })).toBe(9);
    expect(measuredZoom({ L: null, R: 7 })).toBe(7);
    expect(measuredZoom({ L: 6, R: null })).toBe(6);
    expect(measuredZoom({ L: null, R: null })).toBeNull();
  });
});

describe("matchGeometry", () => {
  const target = { x: 720, y: 540 };

  it("pairs a measured zoom with the fovea dimensions (Disparity Scope on Auto)", () => {
    const zoom = resolveZoom({ knob: 0, measured: 8 });
    const g = matchGeometry({ wide, fovea, zoom, scale: 0.5, expand, target });
    expect(g.stripScale).toBe(4.5);
    const tile = foveaTileSize({ ...fovea, zoom: 8, scale: 4.5 });
    expect(g.needle).toEqual({ width: Math.round(tile.width), height: Math.round(tile.height) });
  });

  it("pairs a knob or override zoom with the wide dimensions", () => {
    for (const zoom of [resolveZoom({ knob: 8, measured: 7 }), resolveZoom({ override: 8, measured: 7 })]) {
      const g = matchGeometry({ wide, fovea, zoom, scale: 1, expand, target });
      expect(g.stripScale).toBe(8);
      expect(g.needle).toEqual({ width: 1440, height: 1080 });
    }
  });

  it("centres tile and strip on the target, expanded by the strip factors", () => {
    const g = matchGeometry({ wide, fovea, zoom: resolveZoom({ knob: 4 }), scale: 0, expand, target });
    expect(g.tile).toEqual({ x: 540, y: 405, width: 360, height: 270 });
    expect(g.strip).toEqual({ x: 180, y: 337.5, width: 1080, height: 405 });
    expect(g.stripScale).toBe(1);
  });

  it("clamps the crops to the wide frame near an edge", () => {
    const g = matchGeometry({ wide, fovea, zoom: resolveZoom({ knob: 4 }), scale: 0, expand, target: { x: 10, y: 1075 } });
    expect(g.strip.x).toBe(0);
    expect(g.strip.y + g.strip.height).toBeLessThanOrEqual(wide.height);
    expect(g.strip.height).toBeGreaterThanOrEqual(1);
  });

  it("keeps a sub-unity zoom from enlarging the crops but still scales the needle", () => {
    const g = matchGeometry({ wide, fovea, zoom: resolveZoom({ knob: 0.5 }), scale: 1, expand, target });
    expect(g.tile.width).toBe(1440);
    expect(g.stripScale).toBe(0.5);
  });
});

describe("clampToFrame", () => {
  it("keeps at least one pixel inside the frame", () => {
    expect(clampToFrame({ x: 2000, y: -5, width: 10, height: 10 }, wide)).toEqual({ x: 1440, y: 0, width: 1, height: 10 });
  });
});
