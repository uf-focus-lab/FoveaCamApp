// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// Which cameras an edit reaches while trigger sync follows their exposure.
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const update = vi.hoisted(() => vi.fn(async (_path: string[], _patch: object) => {}));
const pair = vi.hoisted(() => {
  const camera = (serial: string) => ({ serial, exposure: 8000, exposure_range: { min: 20, max: 30_000 }, exposure_auto: "Off", exposure_auto_available: true,
    exposure_time_available: true, gain: 3, gain_range: { min: 0, max: 47 }, gain_auto: "Off", gain_auto_available: true, gain_available: true, pixel_format: "BayerRG12p" });
  return { l: camera("l"), r: camera("r") } as Record<string, ReturnType<typeof camera>>;
});
vi.mock("@orchestrator/store-hub", async (original) => ({ ...await original<object>(), update,
  read: async (path: string[]) => ({ l: { role: "L" }, r: { role: "R" } } as Record<string, object>)[path.at(-1)!] ?? { fovea_sync: false } }));
vi.mock("@orchestrator/camera", () => ({ cameraConfigPath: ({ serial }: { serial: string }) => ["camera", serial] }));
vi.mock("@orchestrator/registry", () => ({ openCamera: (serial: string) => pair[serial] ?? null, openCameras: () => Object.values(pair) }));
import { camerasSession } from "@orchestrator/sessions/cameras";
import { followExposure } from "@orchestrator/camera-settings";
import { flushCameraValues } from "@orchestrator/camera-values";

const session = camerasSession("manual-control");
const set = (edit: object) => session.agentCommand("setCameraValue", { serial: "l", ...edit }) as Promise<any>;
const change = vi.fn(async <T>(write: () => T) => { const done = write(); await flushCameraValues(); return done; });
let end: () => void;
beforeEach(() => { update.mockClear(); change.mockClear(); end = followExposure(["l", "r"], { name: "Trigger sync", change }); });
afterEach(() => end());

it("an exposure sets both with the link off, once, and is saved as the cameras take it; a gain obeys the link", async () => {
  expect(await set({ key: "exposure", value: 5000 })).toMatchObject({ synced: false, exposure: { value: 5000, timedBy: "Trigger sync", other: { role: "R", value: 5000 } }, gain: { timedBy: null, other: null } });
  expect([pair.l!.exposure, pair.r!.exposure, change.mock.calls.length]).toEqual([5000, 5000, 1]);
  expect(update.mock.calls.map(([path]) => path)).toEqual([["camera", "l"], ["camera", "r"]]);
  await set({ key: "gain", value: 9 });
  expect([pair.l!.gain, pair.r!.gain, change.mock.calls.length]).toEqual([9, 3, 1]);
});

it("Auto is refused, and nothing written", async () => {
  await expect(set({ key: "exposure", auto: "Once" })).rejects.toThrow("Trigger sync is timed by it");
  expect([pair.l!.exposure_auto, change.mock.calls.length]).toEqual(["Off", 0]);
});

it("the link decides again once nothing follows", async () => {
  end();
  await set({ key: "exposure", value: 7000 });
  expect([pair.l!.exposure, pair.r!.exposure, change.mock.calls.length]).toEqual([7000, 5000, 0]);
});
