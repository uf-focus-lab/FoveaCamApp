// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// The platform through a calibration run: which refused move is sent again, whose
// angles count, and what ends the run.

import { describe, expect, it, vi } from "vitest";
import { ConnectorError } from "@lib/connector/types";
import type { PlatformReport } from "@lib/platform";
import { FULL_STEP } from "@lib/rig-model";
import { FREE_POSE_SIGMA, POSE_SIGMA, poseSigmaOf } from "@lib/rig-problem";
import { createCarrier, fullStepOf, RunFault } from "@modules/calibrate-rig/carrier";
import type { PlatformLink, PlatformReached } from "@orchestrator/platform-link";

const RAD = Math.PI / 180, TURN = 2 * Math.PI, { signal } = new AbortController(), ASKED = { pan: 6, tilt: -3 };
const step = (microsteps: number | null, perRev: number) => ({ counts: 0, perRev, microsteps });
const REPORT = { id: "a", datum: { count: 1, at: 1000 }, zero: { roll: 0.25 }, steps: [step(16, 19_200)] } as unknown as PlatformReport;
const superseded = () => new ConnectorError("superseded", "A newer move replaced this one.");

function carrier(first: PlatformReport | null = REPORT) {
  const platform = {
    name: "table", connected: true, snaps: true,
    moveTo: vi.fn(async () => {}),
    snapTo: vi.fn(async (): Promise<PlatformReached | null> => ({ pan: 6.1, tilt: -2.9, pose: { heading: 0, pitch: 0, roll: 0.26 } })),
    describe: vi.fn(async (): Promise<PlatformReport | null> => REPORT),
    limits: async () => null, stop: async () => {},
  };
  const slept: number[] = [], counted: string[] = [];
  const it = createCarrier(platform satisfies PlatformLink, first, async ms => { slept.push(ms); });
  return { platform, it, slept, counted, stand: (reached: PlatformReached | null = null) => it.stand(ASKED, reached, signal, error => counted.push(error.code)) };
}

describe("a move", () => {
  it("replaced by someone else's is sent again once, after a pause", async () => {
    const { platform, it: rig, slept } = carrier();
    platform.moveTo.mockRejectedValueOnce(superseded());
    await rig.moveTo(ASKED, signal);
    expect(platform.moveTo).toHaveBeenCalledTimes(2);
    expect(slept).toEqual([100]);
  });

  it("replaced twice, or refused otherwise, is the caller's", async () => {
    const { platform, it: rig, slept } = carrier();
    platform.snapTo.mockRejectedValueOnce(superseded()).mockRejectedValueOnce(superseded());
    await expect(rig.poseAt(ASKED, signal)).rejects.toMatchObject({ code: "superseded" });
    expect(platform.snapTo).toHaveBeenCalledTimes(2);
    platform.moveTo.mockRejectedValueOnce(new ConnectorError("stalled", ""));
    await expect(rig.moveTo(ASKED, signal)).rejects.toMatchObject({ code: "stalled" });
    expect(platform.moveTo).toHaveBeenCalledOnce();
    expect(slept).toHaveLength(1);
  });

  it("to a pose snaps only while the platform tells its steps and does snap", async () => {
    const snapping = carrier();
    expect(await snapping.it.poseAt(ASKED, signal)).toMatchObject({ pan: 6.1 });
    expect(snapping.it.notes).toEqual([]);
    snapping.platform.snaps = false;
    await snapping.it.poseAt(ASKED, signal);
    expect(await snapping.it.poseAt(ASKED, signal)).toBeNull();
    expect(snapping.platform.snapTo).toHaveBeenCalledTimes(2);
    expect(snapping.it.notes).toEqual(["snap_unsupported"]);

    const silent = carrier({ ...REPORT, steps: undefined } as never);
    expect(await silent.it.poseAt(ASKED, signal)).toBeNull();
    expect(silent.platform.snapTo).not.toHaveBeenCalled();
  });
});

describe("where it stands", () => {
  it("is where it came to rest, with the roll since its zero; else what it reports; else what was asked", async () => {
    const { platform, stand } = carrier();
    const reached = await stand({ pan: 6.1, tilt: -2.9, pose: { heading: 0, pitch: 0, roll: 0.26 } });
    expect(reached.byHand).toBe(false);
    [6.1 * RAD, -2.9 * RAD, 0.01 * TURN].forEach((v, i) => expect(reached.command[i]).toBeCloseTo(v, 12));
    platform.describe.mockResolvedValueOnce({ ...REPORT, pan: 5, tilt: 1 } as never);
    expect((await stand()).command).toEqual([5 * RAD, 1 * RAD]);
    expect((await stand()).command).toEqual([6 * RAD, -3 * RAD]);
  });

  it("counts for nothing once the datum changed under poses already taken", async () => {
    const { platform, it: rig, stand } = carrier(), moved = { ...REPORT, datum: { count: 2, at: 2000 } } as PlatformReport;
    await stand();
    platform.describe.mockResolvedValue(moved);
    expect(await stand()).toMatchObject({ byHand: true, command: [0, 0] });
    platform.describe.mockResolvedValue(REPORT);
    expect(await stand()).toMatchObject({ byHand: true });
    expect(rig.notes).toEqual(["datum_changed"]);
  });

  it("still counts when the datum changed before the first pose", async () => {
    const { platform, it: rig, stand } = carrier();
    platform.describe.mockResolvedValue({ ...REPORT, datum: { count: 1, at: 2000 } } as never);
    expect((await stand()).byHand).toBe(false);
    expect((await stand()).byHand).toBe(false);
    expect(rig.notes).toEqual([]);
  });
});

describe("who it is", () => {
  it("ends the run when another platform answers", async () => {
    const { platform, stand } = carrier();
    platform.describe.mockResolvedValue({ ...REPORT, id: "b" } as never);
    const ended = await stand().catch(error => error);
    expect(ended).toBeInstanceOf(RunFault);
    expect(ended).toMatchObject({ code: "platform_changed", message: "table was a and is now b." });
  });

  it("is learnt later when the first question went unanswered", async () => {
    const { it: rig, stand } = carrier(null);
    expect(rig.notes).toEqual(["snap_unsupported", "unidentified"]);
    await stand();
    expect(rig.id).toBe("a");
    expect(rig.notes).toEqual(["snap_unsupported"]);
  });

  it("not answered: counted while it never told a datum, else the pose is the platform's fault", async () => {
    const unknown = carrier(null), known = carrier(), silence = new ConnectorError("timeout", "No answer.");
    unknown.platform.describe.mockRejectedValueOnce(silence);
    expect(await unknown.stand()).toMatchObject({ report: null, byHand: false });
    expect(unknown.counted).toEqual(["timeout"]);
    known.platform.describe.mockRejectedValueOnce(silence);
    await expect(known.stand()).rejects.toBe(silence);
    expect(known.counted).toEqual([]);
  });
});

describe("its full step", () => {
  it("is that of the crank with the largest, and unknown when one does not tell", () => {
    expect(fullStepOf([step(16, 19_200), step(16, 19_200), step(16, 19_200)])).toBeCloseTo(FULL_STEP, 12);
    expect(fullStepOf([step(16, 19_200), step(16, -9_600), step(16, 19_200)])).toBeCloseTo(2 * FULL_STEP, 12);
    for (const none of [undefined, [], [step(null, 19_200)], [step(16, 19_200), step(16, 0)]]) expect(fullStepOf(none)).toBeUndefined();
  });

  it("says how closely its angles are trusted, never closer than a 6:1 motor's", () => {
    expect(poseSigmaOf({ platform: true })).toBe(POSE_SIGMA);
    expect(poseSigmaOf({ platform: false, fullStep: 1 })).toBe(FREE_POSE_SIGMA);
    expect(poseSigmaOf({ platform: true, fullStep: 2 * FULL_STEP })).toEqual([0.6e-3, 0.6e-3, 0.6e-3, 0.05, 0.05, 0.05]);
    expect(poseSigmaOf({ platform: true, fullStep: FULL_STEP / 10 })).toEqual([0.3e-3, 0.3e-3, 0.3e-3, 0.05, 0.05, 0.05]);
  });
});
