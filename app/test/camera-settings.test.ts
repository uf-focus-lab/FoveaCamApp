// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { beforeEach, describe, expect, it } from "vitest";
import {
  cameraSettingsRestored, holdExposure, keepCameraSettings, recordCameraSettings, recordedCameraSettings, restoreCameraSettings,
  type CameraSettings, type SettingsCamera,
} from "@orchestrator/camera-settings";

function fakeCamera(): SettingsCamera & { writes: string[]; features: Record<string, string> } {
  const writes: string[] = [];
  const features: Record<string, string> = { ExposureMode: "TriggerWidth", TriggerMode: "Off", TriggerOverlap: "ReadOut" };
  const state = { exposure: 8_000, exposure_auto: "Off", frame_rate_enable: false, frame_rate: 30,
    gain: 47.994, gain_auto: "Off", trigger_source: "Line3", pixel_format: "BayerRG12p" } as Record<string, unknown>;
  const camera = {
    serial: "L", writes, features,
    exposure_range: { min: 10, max: 40_000 }, frame_rate_range: { min: 1, max: 60 }, gain_range: { min: 0, max: 48 },
    setExposureMode: (mode: string) => { writes.push("ExposureMode=" + mode); features.ExposureMode = mode; return true; },
    getFeature: (name: string) => features[name],
    setFeature: (name: string, value: string) => {
      if (name === "TriggerOverlap" && value === "Off" && features.TriggerMode !== "On") throw new Error("[TriggerOverlap] Value 0 not found");
      writes.push(name + "=" + value); features[name] = value; },
  } as unknown as SettingsCamera & { writes: string[]; features: Record<string, string> };
  for (const key of Object.keys(state))
    Object.defineProperty(camera, key, { enumerable: true, get: () => state[key], set: v => { writes.push(key + "=" + v); state[key] = v; } });
  return camera;
}

describe("overridden camera settings", () => {
  let stored: Map<string, CameraSettings>;
  beforeEach(() => {
    stored = new Map();
    keepCameraSettings({ remember: (serial, s) => stored.set(serial, { ...s }), forget: serial => stored.delete(serial) });
  });

  it("keeps the camera's own value of a setting overridden twice, and forgets what the app restored", () => {
    recordCameraSettings("A", { exposure: 33_000, exposure_mode: "Timed" });
    recordCameraSettings("A", { exposure: 8_000, gain: 0, gain_auto: "Off" });
    expect(stored.get("A")).toEqual({ exposure: 33_000, exposure_mode: "Timed", gain: 0, gain_auto: "Off" });
    cameraSettingsRestored("A", ["exposure", "exposure_mode"]);
    expect(stored.get("A")).toEqual({ gain: 0, gain_auto: "Off" });
    cameraSettingsRestored("A", ["gain", "gain_auto"]);
    expect(stored.has("A")).toBe(false);
    expect(recordedCameraSettings("A")).toBeUndefined();
  });

  it("writes recorded settings back to a camera a crashed session left overridden", () => {
    const camera = fakeCamera();
    const failures = restoreCameraSettings(camera, { exposure_mode: "Timed", trigger_activation: "RisingEdge",
      trigger_overlap: "Off", exposure: 33_246, exposure_auto: "Off", frame_rate_enable: true, frame_rate: 40,
      gain: 0, gain_auto: "Continuous", trigger_source: "Line0", pixel_format: "BayerRG12p" });
    expect(failures).toEqual([]);
    expect(camera.features.ExposureMode).toBe("Timed");
    expect(camera.features).toMatchObject({ TriggerOverlap: "Off", TriggerMode: "Off" });
    expect(camera.writes).not.toContain("TriggerActivation=RisingEdge");
    expect(camera).toMatchObject({ exposure: 33_246, frame_rate_enable: true, frame_rate: 40, gain: 0,
      gain_auto: "Continuous", trigger_source: "Line0", pixel_format: "BayerRG12p" });
    expect(camera.writes.indexOf("ExposureMode=Timed")).toBeLessThan(camera.writes.indexOf("exposure=33246"));
    expect(camera.writes.indexOf("gain=0")).toBeLessThan(camera.writes.indexOf("gain_auto=Continuous"));
    expect(camera.writes).not.toContain("pixel_format=BayerRG12p");
  });

  it("holds an exposure longer than the frame period and writes the camera's own back", async () => {
    const camera = Object.assign(fakeCamera(), { gain_available: true, gain_auto_available: true, getExposureMode: () => "Timed" });
    camera.features.ExposureMode = "Timed";
    camera.frame_rate = 40;
    Object.defineProperty(camera, "exposure_range", { value: { min: 10, max: 200_000 } });
    const hold = holdExposure({ camera: camera as never, reconfigure: async change => change() });
    expect(stored.get("L")).toMatchObject({ exposure: 8_000, frame_rate: 40, gain: 47.994 });
    await hold.set(100_000, 6);
    expect([camera.exposure, camera.frame_rate, camera.gain]).toEqual([100_000, 9.5, 6]);
    await hold.set(33_333, 0);
    expect(camera.frame_rate).toBeCloseTo(28.5, 1);
    camera.frame_rate_enable = false;
    await hold.set(50_000, 0, ({ max }) => max / 4);
    expect([camera.frame_rate_enable, camera.frame_rate]).toEqual([true, 15]);
    const { setExposureMode } = camera;
    camera.setExposureMode = () => true;
    camera.features.ExposureMode = "TriggerWidth";
    expect(await hold.restore()).toEqual(["ExposureMode"]);
    expect(stored.has("L")).toBe(true);
    camera.setExposureMode = setExposureMode;
    expect(await hold.restore()).toEqual([]);
    expect([camera.exposure, camera.frame_rate_enable, camera.frame_rate, camera.gain]).toEqual([8_000, false, 40, 47.994]);
    expect(stored.has("L")).toBe(false);
  });
});
