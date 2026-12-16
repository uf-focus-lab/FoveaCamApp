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
