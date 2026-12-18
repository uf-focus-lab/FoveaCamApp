import { describe, expect, it } from "vitest";
import { defaultScanAmplitude, maximumScanAmplitude, verticalScanFov } from "@modules/mirror-link/amplitude";
import { readPreferences } from "@modules/mirror-link/preferences";

const rad = (degrees: number) => (degrees * Math.PI) / 180;

describe("intrinsic FoV scan default", () => {
  it("rounds the full 90% sweep down to whole degrees, then halves it", () => {
    expect(defaultScanAmplitude(rad(11), rad(11))).toBe(4.5);
    expect(defaultScanAmplitude(rad(50), rad(50))).toBe(22.5);
    expect(defaultScanAmplitude(rad(1), rad(1))).toBe(0);
  });
  it("chooses the smaller vertical FoV regardless of eye order", () => {
    expect(defaultScanAmplitude(rad(13), rad(10.9))).toBe(4.5);
    expect(defaultScanAmplitude(rad(10.9), rad(13))).toBe(4.5);
  });
  it("requires both intrinsic fields of view to be finite and positive", () => {
    for (const invalid of [NaN, Infinity, 0, -1, Math.PI + 0.1])
      expect(defaultScanAmplitude(rad(11), invalid)).toBeNull();
  });
});

describe("MirrorLink preference migration", () => {
  it("migrates shared gain and ignores invalid profile values", () => {
    expect(
      readPreferences({
        gain: 7,
        preview_gain: 4,
        scan_gains: { triangle: 9, zigzag: 8, ellipse: NaN },
      }),
    ).toMatchObject({
      preview_gain: 4,
      scan_gains: { ellipse: 7, zigzag: 8, sawtooth: 7 },
    });
  });
  it("rejects malformed modes and keeps explicit zero manual amplitude", () => {
    const prefs = readPreferences({
      scan_mode: "square",
      scan_amp: 0,
      preview_gain: NaN,
    });
    expect(prefs.scan_mode).toBeUndefined();
    expect(prefs.scan_amp).toBe(0);
    expect(prefs.preview_gain).toBeNull();
  });
});

describe("intrinsic FoV amplitude upper limit", () => {
  it("rounds twice the larger vertical FoV up without changing the default", () => {
    expect(maximumScanAmplitude(rad(10.9), rad(13.2))).toBe(27);
    expect(maximumScanAmplitude(rad(13.2), rad(10.9))).toBe(27);
    expect(defaultScanAmplitude(rad(10.9), rad(13.2))).toBe(4.5);
  });
  it("preserves whole-degree boundaries and rounds fractional excess upward", () => {
    expect(maximumScanAmplitude(rad(11), rad(50))).toBe(100);
    expect(maximumScanAmplitude(rad(11), rad(50.000001))).toBe(101);
    expect(maximumScanAmplitude(rad(0.1), rad(0.1))).toBe(1);
  });
  it("requires a valid intrinsic pair before expanding the range", () => {
    for (const invalid of [NaN, Infinity, 0, -1, Math.PI + 0.1]) {
      expect(maximumScanAmplitude(rad(11), invalid)).toBeNull();
      expect(maximumScanAmplitude(invalid, rad(11))).toBeNull();
    }
  });
});

describe("derived fovea vertical FoV", () => {
  it("uses calibrated image focal and height without target distance or pose", () => {
    expect(verticalScanFov(240, 48)).toBeCloseTo(2 * Math.atan(.1), 12);
    expect(maximumScanAmplitude(verticalScanFov(240, 48)!, verticalScanFov(360, 48)!)).toBe(23);
  });
  it("expands the current measured-camera calibration from the old 2 degree fallback to 5 degrees", () => {
    const left=verticalScanFov(3165.1085500341237*9.30921403916328,1080)!;
    const right=verticalScanFov(3165.1085500341237*9.341644499453356,1080)!;
    expect(maximumScanAmplitude(left,right)).toBe(5);
    expect(defaultScanAmplitude(left,right)).toBe(.5);
  });
  it("rejects absent or degenerate calibrated model values", () => {
    for(const bad of [0,-1,NaN,Infinity]) {
      expect(verticalScanFov(bad,48)).toBeNull();expect(verticalScanFov(240,bad)).toBeNull();
    }
  });
});
