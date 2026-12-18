// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { expect, it } from "vitest";
import type { CalibratedTriple } from "@orchestrator/calibration";
import { alignmentPose, findWideLed, refineAlignment, WideMiss } from "@modules/calibrate-dynamics/live-alignment";

const width = 64, height = 48, max = 4095;
function frames(leds: readonly (readonly { x: number; y: number; light: number }[])[]) {
  return leds.map((sources, frame) => {
    const pixels = Uint16Array.from({ length: width * height }, (_, i) => 110 + i % width + (i + frame) % 4);
    // A static specular highlight is far brighter than the pulsing LED.
    for (let y = 33; y <= 36; y++)
      for (let x = 12; x <= 15; x++) pixels[y * width + x] = 1800;
    for (const { x, y, light } of sources) {
      pixels[y * width + x] += light;
      pixels[y * width + x + 1] += light;
      pixels[(y + 1) * width + x] += light;
      pixels[(y + 1) * width + x + 1] += light;
    }
    return { width, height, max, pixels };
  });
}
const led = { x: 38, y: 20, light: 120 };

it("locates a compact repeating flash in the presence of a brighter static source", () => {
  const spot = findWideLed(frames([[led], [], [led], [], [led]]));
  expect(spot.width).toBe(width);
  expect(spot.height).toBe(height);
  expect(spot.x).toBeCloseTo(38.5, 1);
  expect(spot.y).toBeCloseTo(20.5, 1);
  expect(spot.peak).toBeLessThan(350);
});

it("rejects static highlights, a one-frame transient, low SNR, and multiple flashing sources", () => {
  expect(() => findWideLed(frames([[], [], [], [], []]))).toThrow(/peak change/);
  expect(() => findWideLed(frames([[led], [], [], [], []]))).toThrow(/could not isolate/);
  const dim = { ...led, light: 3 };
  expect(() => findWideLed(frames([[dim], [], [dim], [], [dim]]))).toThrow(/required contrast/);
  const extra = { ...led, x: 20 };
  expect(() => findWideLed(frames([[led, extra], [], [led, extra], [], []]))).toThrow(/Several flashing/);
  const miss = (run: () => unknown) => { try { run(); } catch (error) { return error as WideMiss; } throw new Error("no miss"); };
  expect(miss(() => findWideLed(frames([[], [], [], [], []])))).toMatchObject({ rejection: "none", candidates: [] });
  const several = miss(() => findWideLed(frames([[led, extra], [], [led, extra], [], []])));
  expect(several).toBeInstanceOf(WideMiss);
  expect(several).toMatchObject({ rejection: "multiple" });
  expect(several.candidates).toHaveLength(2);
  expect(several.detail).toMatch(/peak change/);
});

function triple() {
  const p2a = (p: { x: number; y: number }) => ({ x: (p.x - 50) / 1000, y: (p.y - 50) / 1000 });
  const a2v = (a: { x: number; y: number }) => ({ x: 200 * a.x, y: 200 * a.y });
  const v2a = (v: { x: number; y: number }) => ({ x: v.x / 200 + 0.01, y: v.y / 200 });
  // A homography with a 90° orientation change plus a translation.
  const homography = () => [0, -1, 100, 1, 0, -20, 0, 0, 1];
  const lease = { camera: { getFeatureInt: () => 100 } };
  return { baselineMm: 200, zoomOverride: 2, undistort: { focal: { x: 1000, y: 1000 } },
    leases: { L: lease, R: lease },
    conv: { P2A: { C: p2a }, A2V: { L: a2v, R: a2v }, V2A: { L: v2a, R: v2a },
      A2H: { L: homography, R: homography } },
  } as unknown as CalibratedTriple;
}

it("projects a raw wide centroid to per-eye aim with working distance and sweep headroom", () => {
  const rig = triple();
  const spot = { x: 50, y: 55 };
  const far = alignmentPose(rig, spot, null, 48, 2);
  expect(far).toEqual({ left: { x: 0, y: 1 }, right: { x: 0, y: 1 } });
  const near = alignmentPose(rig, spot, 1000, 48, 2);
  expect(near.left.x).toBeCloseTo(200 * Math.atan(0.1), 6);
  expect(near.right.x).toBeCloseTo(-near.left.x, 6);
  expect(() => alignmentPose(rig, spot, 1000, 20, 2)).toThrow(/aim limit/);
});

it("refines using the eye's calibrated orientation and preserves a centered command", () => {
  const rig = triple();
  const held = { x: 1, y: -1 };
  expect(refineAlignment(rig, "L", held, { x: 50, y: 50 }, 48, 2)).toEqual(held);
  const aim = refineAlignment(rig, "L", held, { x: 65, y: 40 }, 48, 2);
  expect(aim.x).toBeGreaterThan(held.x);
  expect(aim.y).toBeGreaterThan(held.y);
});

it("locates a flashing LED whose center saturates only the wide camera", () => {
  const shot = frames([[led], [], [led], [], [led]]);
  for (const i of [0, 2, 4]) shot[i].pixels[led.y * width + led.x] = max;
  const located = findWideLed(shot);
  expect(located.peak).toBe(max);
  expect(Math.abs(located.x - led.x)).toBeLessThan(1);
});

it("estimates scene variation across Bayer phases before searching the full wide frame", () => {
  const w = 800, h = 600;
  const sequence = [0, 1, 0, 1, 0].map(lit => {
    const pixels = new Uint16Array(w * h).fill(18);
    if (lit) {
      // The low-noise red samples alone miss the changing background on the other phases.
      for (let y = 3; y < 475; y += 12) for (let x = 3; x < w - 3; x += 12) {
        const i = y * w + x;
        pixels[i] = pixels[i + 1] = pixels[i + w] = 158;
      }
      pixels.fill(4095, 550 * w + 622, 550 * w + 625);
    }
    return { width: w, height: h, max, pixels };
  });
  expect(findWideLed(sequence)).toMatchObject({ x: 623, y: 550, peak: max });
});

it("locates a defocused LED while rejecting extended and competing flashes", () => {
  function flash(radiusX: number, radiusY: number, extra = false) {
    return frames([[], [], [], [], []].map((_, i) => extra && i % 2 === 0 ? [{ ...led, x: 17, y: 23 }] : []))
      .map((frame, i) => {
        for (let v = -radiusY; v <= radiusY; v++)
          for (let u = -radiusX; u <= radiusX; u++)
            if ((u / radiusX) ** 2 + (v / radiusY) ** 2 <= 1)
              frame.pixels[(led.y + v) * width + led.x + u] += [140, 10, 160, 30, 145][i];
        return frame;
      });
  }

  const spot = findWideLed(flash(5, 6));
  expect(spot.x).toBeCloseTo(led.x, 1);
  expect(spot.y).toBeCloseTo(led.y, 1);
  expect(() => findWideLed(flash(12, 13))).toThrow(/could not isolate/);
  expect(() => findWideLed(flash(14, 2))).toThrow(/could not isolate/);
  expect(() => findWideLed(flash(5, 6, true))).toThrow(/Several flashing/);
});
