// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const update = vi.hoisted(() => vi.fn(async (_path: string[], _patch: object) => {}));
vi.mock("@orchestrator/store-hub", () => ({ update }));

import { cameraSettingsRestored, holdsCameraValue, ownCameraValues, ownsCameraValue, recordCameraSettings } from "@orchestrator/camera-settings";
import { dropCameraValues, editedCameras, flushCameraValues, otherFovea, readCameraValue, saveCameraValue, writeCameraValue, writeCameraValues, writeOneExposure, type ValuesCamera } from "@orchestrator/camera-values";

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

describe("the cameras an edit sets", () => {
  const roles = new Map([["l", "L"], ["c", "C"], ["r", "R"], ["x", undefined]]);
  const edited = (serial: string, synced: boolean) => editedCameras(serial, otherFovea(serial, roles)?.serial ?? null, synced);

  it("are both foveas from either one while they are synced, the tile's own first", () => {
    expect([edited("l", true), edited("r", true)]).toEqual([["l", "r"], ["r", "l"]]);
  });
  it("are the tile's alone when they are not", () => {
    expect([edited("l", false), edited("r", false)]).toEqual([["l"], ["r"]]);
  });
  it("are never others for the wide camera or one without a role", () => {
    expect([edited("c", true), edited("x", true)]).toEqual([["c"], ["x"]]);
  });
  it("need one camera of each role to be a pair", () => {
    expect(otherFovea("l", new Map([["l", "L"], ["c", "C"]]))).toBeNull();
    expect(otherFovea("l", new Map([["l", "L"], ["r", "L"]]))).toBeNull();
    expect(otherFovea("l", new Map([["l", "L"], ["r", "R"], ["s", "R"]]))).toBeNull();
  });
});

describe("reading and writing", () => {
  it("reads value, range and mode, and nothing for a feature the camera lacks", () => {
    expect(readCameraValue(camera(), "exposure", null)).toEqual({ value: 5000, min: 20, max: 30_000, auto: "Continuous", holder: null });
    expect(readCameraValue(camera({ gain_auto_available: false }), "gain", "x")).toMatchObject({ auto: null, holder: "x" });
    expect(readCameraValue(camera({ gain_available: false }), "gain", null)).toBeNull();
  });

  it("shows the camera's own exposure while a run times it by the trigger's width", () => {
    const timed = camera({ exposure_time_available: false });
    expect(readCameraValue(timed, "exposure", "MirrorLink", { value: 4400, auto: "Off" })).toEqual({ value: 4400, min: 20, max: 30_000, auto: "Off", holder: "MirrorLink" });
    const none = camera({ exposure_time_available: false, exposure_range: { min: 0, max: 0 } });
    expect(readCameraValue(none, "exposure", "MirrorLink", { value: 4400 })).toMatchObject({ min: 2200, max: 8800, auto: null });
    expect(readCameraValue(timed, "exposure", null, { value: 4400 })).toBeNull();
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

describe("one edit on two cameras", () => {
  const two = (left = {}, right = {}) => [{ serial: "l", ...camera(left) }, { serial: "r", ...camera(right) }];

  it("sets the key edited and no other", () => {
    const [l, r] = two({ gain_auto: "Off" }, { gain_auto: "Off", gain: 9 });
    const { taken } = writeCameraValues([l!, r!], "exposure", { value: 8000 });
    expect(taken.map(({ patch }) => patch)).toEqual([{ exposure_auto: "Off", exposure: 8000 }, { exposure_auto: "Off", exposure: 8000 }]);
    expect([l!.gain, r!.gain]).toEqual([3, 9]);
  });
  it("stays in the range both have", () => {
    const [l, r] = two({}, { exposure_range: { min: 20, max: 10_000 } });
    writeCameraValues([l!, r!], "exposure", { value: 20_000 });
    expect([l!.exposure, r!.exposure]).toEqual([10_000, 10_000]);
  });
  it("gives both the value the edited one found when auto ends", () => {
    const [l, r] = two({ exposure: 5000 }, { exposure: 7000 });
    writeCameraValues([l!, r!], "exposure", { auto: "Off" });
    expect([l!.exposure, r!.exposure]).toEqual([5000, 5000]);
  });
  it("names the camera that did not take it, and returns what the other took", () => {
    const [l, r] = two({}, { gain_auto_available: false });
    const { taken, refused } = writeCameraValues([l!, r!], "gain", { auto: "Once" });
    expect(taken).toEqual([{ camera: l, patch: { gain_auto: "Once" } }]);
    expect(refused).toEqual([expect.stringContaining("Camera r did not take the gain")]);
  });

  it("of an exposure that must be one for both, puts the first back when the second refuses", () => {
    const [l, r] = two({ exposure: 8000, exposure_auto: "Off" }, { exposure: 8000, exposure_auto: "Off" });
    Object.defineProperty(r!, "exposure", { get: () => 8000, set: () => { throw new Error("access-denied"); } });
    expect(writeOneExposure([l!, r!], { value: 5000 })).toEqual({ taken: [], refused: [expect.stringContaining("Camera r did not take the exposure")] });
    expect([l!.exposure, r!.exposure]).toEqual([8000, 8000]);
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
