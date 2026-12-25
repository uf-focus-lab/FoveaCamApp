// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { afterEach, describe, expect, it, vi } from "vitest";
import { profileOf } from "../electron/profile";

const native = vi.hoisted(() => ({ lists: 0, matches: 0 }));
vi.mock("core/Aravis", () => ({ Camera: { list: async () => (native.lists++, []) } }));
vi.mock("@orchestrator/controller", () => ({ Controller: { match: async () => (native.matches++, null) } }));

const DEV = { VITE_DEV_SERVER_URL: "http://localhost:5173", FOVEA_DATA_PATH: "/tmp/profile" };

describe("a run's profile", () => {
  it("is Electron's own unless an unpackaged dev run names another", () => {
    expect(profileOf(DEV, true)).toEqual({ redirected: null, rig: true });
    expect(profileOf({ FOVEA_DATA_PATH: "/tmp/profile" }, false)).toEqual({ redirected: null, rig: true });
    expect(profileOf({ VITE_DEV_SERVER_URL: "x" }, false)).toEqual({ redirected: null, rig: true });
  });
  it("gets the rig only when asked for a second time", () => {
    expect(profileOf(DEV, false)).toEqual({ redirected: "/tmp/profile", rig: false });
    expect(profileOf({ ...DEV, FOVEA_DATA_PATH_RIG: "1" }, false)).toEqual({ redirected: "/tmp/profile", rig: true });
  });
});

describe("without the right to the rig", () => {
  afterEach(() => vi.unstubAllEnvs());
  it("no camera is listed or opened and no controller is looked for", async () => {
    vi.stubEnv("FOVEA_NO_RIG", "1");
    const { acquire } = await import("@orchestrator/registry");
    const { listCameraInfo } = await import("@orchestrator/camera");
    const { controllerSession } = await import("@orchestrator/sessions/controller");
    expect(await listCameraInfo()).toEqual([]);
    expect(await acquire("CAM1")).toBeNull();
    expect(await controllerSession().agentCommand("connect", undefined)).toBeFalsy();
    expect(native).toEqual({ lists: 0, matches: 0 });
    vi.stubEnv("FOVEA_NO_RIG", "");
    await listCameraInfo();
    expect(native.lists).toBe(1);
  });
});
