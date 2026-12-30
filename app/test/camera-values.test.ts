// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const update = vi.hoisted(() => vi.fn(async (_path: string[], _patch: object) => {}));
vi.mock("@orchestrator/store-hub", () => ({ update }));

import { cameraSettingsRestored, holdsCameraValue, ownCameraValues, ownsCameraValue, recordCameraSettings } from "@orchestrator/camera-settings";
import { dropCameraValues, flushCameraValues, readCameraValue, saveCameraValue, writeCameraValue, type ValuesCamera } from "@orchestrator/camera-values";

const camera = (over: Partial<ValuesCamera> = {}) => ({
  exposure: 5000, exposure_range: { min: 20, max: 30_000 }, exposure_auto: "Continuous", exposure_auto_available: true, exposure_time_available: true,
  gain: 3, gain_range: { min: 0, max: 47 }, gain_auto: "Off", gain_auto_available: true, gain_available: true, ...over,
}) as ValuesCamera;

describe("who sets a camera's value", () => {
  it("is the app for the keys it owns, until it lets go", () => {
    const end = ownCameraValues("L", ["gain"]);
    expect([ownsCameraValue("L", "gain"), ownsCameraValue("L", "exposure"), ownsCameraValue("R", "gain")]).toEqual([true, false, false]);
    end();
    expect(ownsCameraValue("L", "gain")).toBe(false);
  });

  it("is a run while it overrides the setting", () => {
    recordCameraSettings("L", { gain: 4 });
    expect([holdsCameraValue("L", "gain"), holdsCameraValue("L", "exposure")]).toEqual([true, false]);
    cameraSettingsRestored("L", ["gain"]);
    expect(holdsCameraValue("L", "gain")).toBe(false);
  });
});

describe("reading and writing", () => {
  it("reads value, range and mode, and nothing for a feature the camera lacks", () => {
    expect(readCameraValue(camera(), "exposure", null)).toEqual({ value: 5000, min: 20, max: 30_000, auto: "Continuous", holder: null });
    expect(readCameraValue(camera({ gain_auto_available: false }), "gain", "x")).toMatchObject({ auto: null, holder: "x" });
    expect(readCameraValue(camera({ gain_available: false }), "gain", null)).toBeNull();
  });

  it("a value leaves auto and stays in range", () => {
    const cam = camera();
    expect(writeCameraValue(cam, "exposure", { value: 1e6 })).toEqual({ exposure_auto: "Off", exposure: 30_000 });
    expect([cam.exposure_auto, cam.exposure]).toEqual(["Off", 30_000]);
  });

  it("leaving auto keeps the value the camera found", () => {
    expect(writeCameraValue(camera(), "exposure", { auto: "Off" })).toEqual({ exposure_auto: "Off", exposure: 5000 });
  });

  it.each(["Once", "Continuous"] as const)("auto %s writes and saves that mode alone", (auto) => {
    const cam = camera({ gain_auto: "Off" });
    expect(writeCameraValue(cam, "gain", { auto })).toEqual({ gain_auto: auto });
    expect([cam.gain_auto, cam.gain]).toEqual([auto, 3]);
  });

  it("refuses auto where there is none, and what is no number", () => {
    expect(() => writeCameraValue(camera({ gain_auto_available: false }), "gain", { auto: "Once" })).toThrow();
    expect(() => writeCameraValue(camera(), "gain", { value: NaN })).toThrow();
  });
});

describe("saving", () => {
  beforeEach(() => { vi.useFakeTimers(); update.mockClear(); });
  afterEach(() => { vi.useRealTimers(); });

  it("writes a drag once, with the newest of each key", () => {
    saveCameraValue("L", ["L"], { exposure: 1 });
    saveCameraValue("L", ["L"], { gain: 2 });
    saveCameraValue("L", ["L"], { exposure: 3 });
    expect(update).not.toHaveBeenCalled();
    vi.runAllTimers();
    expect(update.mock.calls).toEqual([[["L"], { exposure: 3, gain: 2 }]]);
  });

  it("saves at once when the session ends, and never what was dropped", async () => {
    saveCameraValue("L", ["L"], { gain: 2 });
    saveCameraValue("R", ["R"], { gain: 3 });
    dropCameraValues("L");
    await flushCameraValues();
    vi.runAllTimers();
    expect(update.mock.calls).toEqual([[["R"], { gain: 3 }]]);
  });
});
