// Copyright (c) 2026 Yuxuan Zhang. MIT license.
import { expect, it } from "vitest";
import type { Camera } from "core/Aravis";
import { WideCameraControls } from "@modules/multi-fovea/wide-controls";

it("shortens the wide exposure before raising cadence and keeps deliberate adjustments", () => {
  const camera = {
    exposure_auto_available: true, exposure_auto: "Continuous", exposure: 33_246,
    exposure_range: { min: 10, max: 40_000 }, frame_rate_enable: false, frame_rate: 30,
    get frame_rate_range() { return { min: 1, max: Math.min(59.99, 1e6 / this.exposure) }; },
  };
  const controls = new WideCameraControls(camera as unknown as Camera);
  controls.trackStrips(true);
  expect(camera).toMatchObject({ exposure_auto: "Off", exposure: 8000, frame_rate_enable: true, frame_rate: 59.99 });
  controls.set("exposureUs", 5000);
  controls.trackStrips(false);
  expect(camera).toMatchObject({ exposure: 5000, frame_rate_enable: false, frame_rate: 30 });
  controls.trackStrips(true);
  expect(camera.exposure).toBe(5000);
  controls.restore();
  expect(camera).toMatchObject({ exposure_auto: "Continuous", exposure: 33_246, frame_rate_enable: false, frame_rate: 30 });
});

it("raises the wide gain by what the moving-strip exposure takes from the image, within its range", () => {
  const camera = {
    exposure_auto_available: true, exposure_auto: "Off", exposure: 33_246,
    exposure_range: { min: 10, max: 40_000 }, frame_rate_enable: true, frame_rate: 30,
    frame_rate_range: { min: 1, max: 60 },
    gain_auto_available: true, gain_auto: "Continuous", gain: 0, gain_range: { min: 0, max: 47.994 },
  };
  const controls = new WideCameraControls(camera as unknown as Camera);
  controls.trackStrips(true);
  expect(camera.exposure).toBe(8000);
  expect(camera.gain).toBeCloseTo(20 * Math.log10(33_246 / 8000), 9);
  expect(camera.gain_auto).toBe("Off");
  controls.trackStrips(false);
  expect(camera).toMatchObject({ exposure: 33_246, gain: 0, gain_auto: "Continuous" });

  camera.gain = 40;
  camera.gain_auto = "Off";
  controls.trackStrips(true);
  expect(camera.gain).toBe(47.994);
  controls.trackStrips(false);
  controls.set("gainDb", 6);
  controls.trackStrips(true);
  expect(camera.gain).toBe(6);
});
