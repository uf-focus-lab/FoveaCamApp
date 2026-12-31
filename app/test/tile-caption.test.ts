// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// What stands in the captions of the camera tiles.
import { expect, it } from "vitest";
import type { CameraValue, CameraValues } from "@lib/orchestrator/camera-contract";
import { captionValues, linkedTitle } from "@src/components/camera-values";
import { triggerStatus } from "@src/components/trigger-status";

const value = (value: number, patch: Partial<CameraValue> = {}): CameraValue =>
  ({ value, min: 0, max: 1e5, auto: "Off", holder: null, timedBy: null, other: null, ...patch });
const values = (patch: Partial<CameraValues>): CameraValues => ({ exposure: null, gain: null, synced: null, format: null, ...patch });

it("shows the values that the camera has here, and who sets them", () => {
  expect(captionValues(values({ exposure: value(4400), gain: value(3) }))).toEqual({ texts: ["4.40 ms", "3.0 dB"], title: "Exposure 4.40 ms · Gain 3.0 dB" });
  expect(captionValues(values({ exposure: value(4400, { auto: "Continuous" }) }))).toEqual({ texts: ["4.40 ms"], title: "Exposure 4.40 ms (auto)" });
  expect(captionValues(values({ exposure: value(4400, { holder: "MirrorLink" }) })).title).toBe("Exposure 4.40 ms (MirrorLink)");
  expect(captionValues(null).texts).toEqual([]);
});

it("marks the foveas as linked for what an edit sets on both", () => {
  expect(linkedTitle(values({ exposure: value(1), gain: value(1), synced: true }))).toBe("Exposure and Gain linked: an edit of L or R sets both");
  expect(linkedTitle(values({ exposure: value(1), synced: true }))).toMatch(/^Exposure linked/);
  for (const none of [null, values({ synced: true }), values({ gain: value(1), synced: false })]) expect(linkedTitle(none)).toBeNull();
});

it("tells free-run, waiting and paired apart by their glyphs, the reason or the rate in the title", () => {
  const off = { on: false, trigger: null, blocked: null };
  const trigger = { hz: 59.9, pulseMs: 7.4, frames: 1840, rejects: 0, timeouts: 1 };
  expect(triggerStatus(off)).toMatchObject({ state: "idle", text: "free-run" });
  expect(triggerStatus({ ...off, on: true, blocked: "Left and Right exposures differ" })).toMatchObject({ state: "warning", text: "L ≠ R exposure", exposure: true, title: expect.stringContaining("exposures differ") });
  expect(triggerStatus({ ...off, on: true, blocked: "no controller connected" }).exposure).toBeUndefined();
  expect(triggerStatus({ ...off, on: true, trigger })).toEqual({ state: "ok", text: "≈ 59.9 Hz · pulse 7.4 ms", title: "Trigger sync, paired: ≈ 59.9 Hz · pulse 7.4 ms\n1840 frames, 0 rejects, 1 timeouts" });
  expect(triggerStatus({ ...off, on: true, trigger: { ...trigger, hz: null } }).text).toBe("paired · measuring…");
  expect(triggerStatus({ ...off, on: true, refused: { state: "fault", text: "halted", title: "The output is off" } as never })).toMatchObject({ state: "fault", text: "free-run — halted" });
});
