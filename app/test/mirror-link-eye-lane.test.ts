// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// How one eye's program is flown, and which exposures follow it.

import { beforeEach, expect, it, vi } from "vitest";
import type { Eye } from "@lib/eyes";
import { statusOf } from "@lib/motion-status";

vi.mock("@orchestrator/camera-settings", () => ({
  holdTriggeredCameras: () => ({
    arm: async (_side: Eye, pulseUs: number) => ({ exposure_mode: "TriggerWidth", exposure_us: pulseUs, frame_rate: 200 }),
    limits: () => ({ frame_rate_max: 200, readout_us: 2000 }),
    restore: async () => ["L gain"],
  }),
}));
const MS = 1_000_000n;
vi.mock("@orchestrator/time-align", () => ({ hostNowNs: () => 1_000_000_000n }));
import { DEFAULT_SCAN_PROFILE } from "@modules/mirror-link/contract";
import { createEyeLane } from "@modules/mirror-link/eye-lane";
import { eyeScanPlan, nominalTiming } from "@modules/mirror-link/scan-program";

const readouts: object[] = [], exposed: any[] = [], cancelled: number[] = [];
let answer: () => object;
const plan = eyeScanPlan({ ...DEFAULT_SCAN_PROFILE, scan_mode: "ellipse", scan_hz: 10 });
const CENTER = { x: 0, y: 0 };

beforeEach(() => {
  readouts.length = exposed.length = cancelled.length = 0;
  answer = () => ({ left: nominalTiming(plan), phaseAnchorNs: 7n });
});
const make = () => createEyeLane({ motion: () => ({ lease: {
  setReadout: (us: object) => void readouts.push(us),
  scan: async () => answer(),
  expose: (request: object) => exposed.push(request),
  cancelExposure: (id: number) => void cancelled.push(id),
} }) as any });
const play = (lane: ReturnType<typeof make>) => lane.play("L", plan, CENTER, { phaseAnchorNs: 7n }, null);

it("spaces the exposures by the readout of the armed cameras, and by none once they have their settings back", async () => {
  const lane = make();
  expect(await play(lane)).toMatchObject({ applied: { periodUs: plan.periodUs }, anchorNs: 7n, refusal: null });
  await lane.arm("L", {} as any, 500);
  await play(lane);
  expect(await lane.disarm()).toEqual(["L gain"]);
  await play(lane);
  expect(readouts).toEqual([{ L: 0, R: 0 }, { L: 2000, R: 2000 }, { L: 0, R: 0 }]);
  expect(await lane.disarm()).toEqual([]);
});

it("answers a refusal, and throws what is none", async () => {
  const lane = make();
  const failing = (error: Error) => { answer = () => { throw error; }; return play(lane); };
  expect(await failing(Object.assign(new Error("too fast"), { code: "Slew" }))).toMatchObject({ applied: null, refusal: { fault: "Slew", detail: "too fast" } });
  expect(statusOf(await failing(Object.assign(new Error(), { code: "Superseded" })).catch(e => e)).kind).toBe("cancelled");
  await expect(failing(new Error("closed"))).rejects.toThrow("closed");
  answer = () => ({ right: nominalTiming(plan), phaseAnchorNs: 7n });
  await expect(play(lane)).rejects.toThrow("drew no L scan");
});

it("exposes each window at its offset from the anchor; new exposures take over at once under a new label", () => {
  const lane = make();
  const eye = {
    applied: { periodUs: 20_000, windows: [{ tOffsetUs: 0, pulseUs: 500 }, { tOffsetUs: 10_000, pulseUs: 700 }] } as any,
    anchorNs: 0n, requests: [] as number[], settledAtNs: 0n, replacing: false, lastOkTriggerNs: 5n,
  };
  lane.expose("L", eye);
  const first = { cameras: ["L"], everyUs: 20_000, throughTransfers: true, replaces: [], program: 1 };
  expect(exposed).toEqual([
    { ...first, slot: 0, pulseUs: 500, atNs: 1020n * MS },
    { ...first, slot: 1, pulseUs: 700, atNs: 1010n * MS },
  ]);
  expect(eye).toMatchObject({ requests: [1, 2], settledAtNs: 1010n * MS, replacing: false, lastOkTriggerNs: 0n });
  lane.expose("L", eye);
  expect(exposed.slice(2).map(({ atNs, replaces, program }) => [atNs, replaces, program])).toEqual([[1000n * MS, [1, 2], 2], [1010n * MS, [1, 2], 2]]);
  expect(eye).toMatchObject({ requests: [3, 4], settledAtNs: 1000n * MS, replacing: true });
  lane.cancel(eye);
  expect([cancelled, eye.requests]).toEqual([[3, 4], []]);
});

it("shifts one eye's anchor alone, until the scan ends", () => {
  const lane = make(), shifted = { ...plan, phaseUs: 2 };
  lane.shift("L", 300);
  lane.shift("L", -50);
  expect([lane.anchorFor("L", shifted, 1000n), lane.anchorFor("R", shifted, 1000n)]).toEqual([3250n, 3000n]);
  lane.unshift();
  expect(lane.anchorFor("L", shifted, 1000n)).toBe(3000n);
});
