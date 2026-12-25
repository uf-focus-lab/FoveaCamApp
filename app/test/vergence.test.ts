// The match sizes, the magnification order, the pose a loop starts from, and the wide
// view's markers. The vergence law is tested in test/motion-units.cpp.

import { describe, expect, it } from "vitest";

import {
  foveaFootprintOnWide,
  foveaTileSize,
  matchMagnification,
  seedVergence,
} from "@lib/vergence/vergence";
import {
  fitMagnification,
  recordMagnification,
  type MagnificationSample,
} from "@lib/coordinate-conversions";
import { distanceToVerge } from "@lib/stereo";

// The fovea↔wide template match is only meaningful when the fovea tile and the
// wide guide strip render the SAME angular content at the SAME pixel scale. The
// fovea frame spans the wide FOV divided by the magnification `zoom`, so in
// wide-frame pixels it covers `width / zoom`; the guide strip is downsampled by
// `scale`, so that same footprint is `(width / zoom) * scale` strip pixels. The
// fovea tile MUST be resized to exactly that many pixels — i.e. `foveaTileSize`
// must apply the magnification identically to both sides. These pin that
// invariant so a regression that dropped `zoom` from one side (matching a
// full-resolution fovea against an un-demagnified strip — the "same pixel scale"
// class of bug) can't pass silently.
//
// NOTE: the magnification used here is the session's nominal
// `zoom` STATE (default 9.0), not the calibration-measured fovea/wide ratio
// (`findPinholeProjection` measures it as `scale` but discards it). The math is
// self-consistent for any `zoom`; correctness of the *absolute* scale still
// hinges on `zoom` matching the real optics — see docs/spec/
// disparity-scope.md.
describe("foveaTileSize (fovea↔wide match scale-consistency)", () => {
  const stripFootprintPx = (width: number, zoom: number, scale: number) =>
    (width / zoom) * scale;

  it("resizes the fovea tile to the strip footprint of one fovea frame", () => {
    for (const zoom of [1, 4, 9, 12.5]) {
      for (const scale of [1, 3, 9]) {
        const { width, height } = foveaTileSize({
          width: 1440,
          height: 1080,
          zoom,
          scale,
        });
        expect(width).toBeCloseTo(stripFootprintPx(1440, zoom, scale));
        expect(height).toBeCloseTo(stripFootprintPx(1080, zoom, scale));
      }
    }
  });

  it("keeps tile:strip pixel ratio at 1:1 regardless of zoom (both demagnify by zoom)", () => {
    // A fixed physical patch spanning `wPx` wide-frame pixels lands on the strip
    // as `wPx * scale` px and on the fovea tile as `wPx * scale` px too — the
    // `zoom` factor cancels between the two sides. If it didn't cancel, CCOEFF
    // template matching (not scale-invariant) would fail.
    const scale = 3;
    const wPx = 20; // a patch 20 wide-pixels across
    for (const zoom of [1, 6, 9, 15]) {
      const tile = foveaTileSize({ width: 1440, height: 1080, zoom, scale });
      const tilePxPerWidePx = tile.width / (1440 / zoom); // fovea-frame → tile
      const stripPxPerWidePx = scale; // wide strip downsample factor
      expect(tilePxPerWidePx * wPx).toBeCloseTo(stripPxPerWidePx * wPx);
    }
  });
});

// The measured-magnification derivation is a distance-and-size-free
// ratio of the two cameras' marker quads: preferred from the wide camera's
// view of the SAME side marker (everything cancels), else the
// center-marker fallback with the marker-size metadata. Injected
// `area` keeps the math pure; here we use a shoelace area on synthetic quads.
function shoelace(pts: Point2d[]): number {
  let a = 0;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i]!;
    const q = pts[(i + 1) % pts.length]!;
    a += p.x * q.y - q.x * p.y;
  }
  return Math.abs(a) / 2;
}
/** An axis-aligned square quad of the given side length (area = side²). */
function square(side: number): Point2d[] {
  return [
    { x: 0, y: 0 },
    { x: side, y: 0 },
    { x: side, y: side },
    { x: 0, y: side },
  ];
}

describe("recordMagnification (marker-quad ratio, distance/size-free)", () => {
  it("preferred: sqrt(area(fovea) / area(wide side marker)) — 9× linear ⇒ 9", () => {
    // Fovea sees the side marker 9× larger (linear) than the wide camera does.
    const d: MagnificationSample = {
      img_points: square(90),
      wide_img_points: square(10),
    };
    expect(recordMagnification(d, shoelace)).toBeCloseTo(9);
  });

  it("fallback: center-marker ratio scaled by center_mm/side_mm", () => {
    // Fovea side-marker quad 90px; wide CENTER-marker quad 10px → sqrt ratio 9.
    // The center marker is half the physical size of the side (10mm vs 20mm),
    // so the true magnification is 9 × (center_mm/side_mm) = 9 × 0.5 = 4.5.
    const d: MagnificationSample = {
      img_points: square(90),
      wide_center_points: square(10),
      marker: { side_mm: 20, center_mm: 10 },
    };
    expect(recordMagnification(d, shoelace)).toBeCloseTo(4.5);
  });

  it("prefers the side-marker quad over the center-marker fallback when both exist", () => {
    const d: MagnificationSample = {
      img_points: square(90),
      wide_img_points: square(10), // preferred → 9
      wide_center_points: square(30), // fallback would give 3 × ratio
      marker: { side_mm: 20, center_mm: 10 },
    };
    expect(recordMagnification(d, shoelace)).toBeCloseTo(9);
  });

  it("excludes a record with neither wide quad (→ null)", () => {
    expect(recordMagnification({ img_points: square(90) }, shoelace)).toBeNull();
    // Center quad present but NO marker metadata → fallback unusable → null.
    expect(
      recordMagnification(
        { img_points: square(90), wide_center_points: square(10) },
        shoelace,
      ),
    ).toBeNull();
  });
});

describe("fitMagnification (mean/std over supporting records)", () => {
  it("averages the per-record magnifications and reports the spread", () => {
    const ds: MagnificationSample[] = [
      { img_points: square(80), wide_img_points: square(10) }, // 8
      { img_points: square(100), wide_img_points: square(10) }, // 10
    ];
    const { magnification, magnification_std } = fitMagnification(ds, shoelace);
    expect(magnification).toBeCloseTo(9); // (8 + 10) / 2
    expect(magnification_std).toBeCloseTo(1); // |8-9| == |10-9| == 1
  });

  it("skips records with no wide quad, keeping the supported ones", () => {
    const ds: MagnificationSample[] = [
      { img_points: square(90), wide_img_points: square(10) }, // 9
      { img_points: square(90) }, // excluded
    ];
    expect(fitMagnification(ds, shoelace).magnification).toBeCloseTo(9);
  });

  it("returns null when NO record supports a measurement (legacy dataset)", () => {
    const ds: MagnificationSample[] = [
      { img_points: square(90) },
      { img_points: square(120) },
    ];
    expect(fitMagnification(ds, shoelace)).toEqual({
      magnification: null,
      magnification_std: null,
    });
    expect(fitMagnification([], shoelace)).toEqual({
      magnification: null,
      magnification_std: null,
    });
  });
});

// Precedence: an explicit nominal `zoom > 0` is
// AUTHORITATIVE over the measured magnification. A zoom of 0 is the "Auto"
// state → use the measured value, else 1. Session and UI both mirror this.
describe("matchMagnification (precedence — explicit zoom wins, 0 = Auto)", () => {
  it("an explicit zoom > 0 is authoritative, even over a measured value", () => {
    expect(matchMagnification(8.7, 9)).toBe(9);
    expect(matchMagnification(8.7, 1)).toBe(1);
    expect(matchMagnification(8.7, 42)).toBe(42);
    // No measured value at all — the explicit zoom still drives.
    expect(matchMagnification(null, 12)).toBe(12);
  });

  it("zoom === 0 (Auto) falls back to the measured magnification", () => {
    expect(matchMagnification(8.7, 0)).toBe(8.7);
    expect(matchMagnification(9, 0)).toBe(9);
  });

  it("zoom === 0 with no valid measured value → 1 (degenerate but honest)", () => {
    expect(matchMagnification(null, 0)).toBe(1);
    expect(matchMagnification(undefined, 0)).toBe(1);
    // Degenerate measured values are rejected in Auto too, → 1.
    expect(matchMagnification(0, 0)).toBe(1);
    expect(matchMagnification(-1, 0)).toBe(1);
    expect(matchMagnification(NaN, 0)).toBe(1);
    expect(matchMagnification(Infinity, 0)).toBe(1);
  });

  it("a non-finite/negative nominal zoom is treated as unset (→ measured/1)", () => {
    expect(matchMagnification(8.7, -2)).toBe(8.7); // negative ⇒ Auto ⇒ measured
    expect(matchMagnification(null, -2)).toBe(1); // and no measured ⇒ 1
    expect(matchMagnification(8.7, NaN)).toBe(8.7);
  });

  it("full chain: knob > per-triple override > measured > 1", () => {
    // The knob (nominal zoom > 0) is authoritative — wins over BOTH the
    // override and the measured value.
    expect(matchMagnification(8.7, 9, 5)).toBe(9);
    // Auto (knob 0): the per-triple override wins over the measured value.
    expect(matchMagnification(8.7, 0, 5)).toBe(5);
    // Auto with no override: the measured value drives.
    expect(matchMagnification(8.7, 0, null)).toBe(8.7);
    expect(matchMagnification(8.7, 0, undefined)).toBe(8.7);
    // Auto with no override AND no measured: the honest 1× floor.
    expect(matchMagnification(null, 0, null)).toBe(1);
    // Override wins even when there is no measured value at all.
    expect(matchMagnification(null, 0, 6)).toBe(6);
  });

  it("rejects a degenerate override at its tier (falls through to measured/1)", () => {
    expect(matchMagnification(8.7, 0, 0)).toBe(8.7); // 0 override ⇒ measured
    expect(matchMagnification(8.7, 0, -3)).toBe(8.7); // negative ⇒ measured
    expect(matchMagnification(8.7, 0, NaN)).toBe(8.7); // NaN ⇒ measured
    expect(matchMagnification(8.7, 0, Infinity)).toBe(8.7); // ∞ ⇒ measured
    expect(matchMagnification(null, 0, 0)).toBe(1); // 0 override, no measured ⇒ 1
    // The 2-arg call is the override-absent case.
    expect(matchMagnification(8.7, 0)).toBe(8.7);
    expect(matchMagnification(8.7, 9)).toBe(9);
  });

  it("feeds foveaTileSize consistently in both modes (tile:strip stays 1:1)", () => {
    // Whichever magnification wins, BOTH the tile and the strip divide by it,
    // so the pixel-scale agreement is preserved.
    for (const [measured, nominal] of [
      [8.62, 9], // explicit zoom drives
      [8.62, 0], // Auto → measured drives
    ] as const) {
      const zoom = matchMagnification(measured, nominal);
      const tile = foveaTileSize({ width: 1440, height: 1080, zoom, scale: 3 });
      expect(tile.width).toBeCloseTo((1440 / zoom) * 3);
      expect(tile.height).toBeCloseTo((1080 / zoom) * 3);
    }
  });
});

// The per-eye pose markers on the wide C view must draw at the fovea FOOTPRINT
// (the magnified fovea frame shrinks onto the wide view by the app-config zoom),
// not at the full wide-frame size — user-reported marker-scaling bug.
describe("foveaFootprintOnWide (wide-view marker size)", () => {
  it("shrinks a full frame by the zoom ratio", () => {
    expect(foveaFootprintOnWide({ width: 1440, height: 1080 }, 9)).toEqual({
      width: 160,
      height: 120,
    });
    expect(foveaFootprintOnWide({ width: 1200, height: 900 }, 3)).toEqual({
      width: 400,
      height: 300,
    });
  });

  it("clamps zoom to >= 1 (a <1 zoom can't shrink the wide FOV)", () => {
    const full = { width: 1440, height: 1080 };
    expect(foveaFootprintOnWide(full, 1)).toEqual(full);
    expect(foveaFootprintOnWide(full, 0.5)).toEqual(full);
    expect(foveaFootprintOnWide(full, 0)).toEqual(full);
  });

  it("matches the sliced-center crop math (width/zoom × height/zoom)", () => {
    // The overlay footprint and the kernel's sliced crop MUST agree so the
    // markers frame exactly the tile the sliced view shows.
    for (const zoom of [1, 4, 9, 12.5]) {
      const f = foveaFootprintOnWide({ width: 1440, height: 1080 }, zoom);
      const z = Math.max(1, zoom);
      expect(f.width).toBeCloseTo(1440 / z);
      expect(f.height).toBeCloseTo(1080 / z);
    }
  });
});

// The drag-release seam (user-reported "mirror jumps to another location"):
// `seedVergence` inverts the native law's reconstruction. A parallel drag (both
// eyes on the SAME ray) MUST seed verge/v_shift = 0; the jump was recovering the
// angles from the pinned VOLTS through the asymmetric per-eye V2A, which returns
// gL ≠ gR and fabricates a toe-in. Seeding from the KNOWN ray keeps them 0.
describe("seedVergence (drag-release reconstruction — no fabricated toe-in)", () => {
  it("a PARALLEL gaze (gL == gR) seeds verge = v_shift = 0 and pan = ray − target", () => {
    const ray = { x: 0.2, y: -0.1 };
    const aT = { x: 0.15, y: -0.05 };
    const seed = seedVergence(ray, ray, aT, 200);
    expect(seed.verge).toBe(0);
    expect(seed.v_shift).toBe(0);
    expect(seed.pan.x).toBeCloseTo(ray.x - aT.x);
    expect(seed.pan.y).toBeCloseTo(ray.y - aT.y);
  });

  it("target == drag ray ⇒ pan = 0 (resume exactly at the dragged ray)", () => {
    const ray = { x: 0.3, y: 0.05 };
    const seed = seedVergence(ray, ray, ray, 200);
    expect(seed.pan.x).toBeCloseTo(0);
    expect(seed.pan.y).toBeCloseTo(0);
    expect(seed.verge).toBe(0);
    expect(seed.v_shift).toBe(0);
  });

  it("DOCUMENTS the bug: asymmetric per-eye angles (the volt round-trip) fabricate verge + v_shift", () => {
    // A parallel drag round-tripped through independent L/R V2A regressions
    // comes back as two slightly different angles (the OLD seed path).
    const ray = { x: 0.2, y: -0.1 };
    const gL = { x: ray.x + 0.01, y: ray.y + 0.006 };
    const gR = { x: ray.x - 0.008, y: ray.y - 0.004 };
    const round = seedVergence(gL, gR, ray, 200);
    expect(Math.abs(round.verge)).toBeGreaterThan(0); // fabricated toe-in = the jump
    expect(Math.abs(round.v_shift)).toBeGreaterThan(0);
    // Seeding from the KNOWN ray instead keeps both exactly 0.
    const direct = seedVergence(ray, ray, ray, 200);
    expect(direct.verge).toBe(0);
    expect(direct.v_shift).toBe(0);
  });

  it("recovers a genuine finite verge from a truly converged pose (generic override path)", () => {
    // Build gL/gR from the forward model at distance z; the inverse returns z.
    const baseline = 200;
    const z = 1000;
    const ray = { x: 0.1, y: 0.02 };
    const b = baseline / 2;
    const x = z * Math.tan(ray.x);
    const gL = { x: Math.atan2(x + b, z), y: ray.y + 0.03 };
    const gR = { x: Math.atan2(x - b, z), y: ray.y - 0.03 };
    const seed = seedVergence(gL, gR, ray, baseline);
    expect(seed.verge).toBeCloseTo(distanceToVerge(z, baseline));
    expect(seed.v_shift).toBeCloseTo(0.03);
    expect(seed.pan.x).toBeCloseTo(0);
    expect(seed.pan.y).toBeCloseTo(0);
  });
});
