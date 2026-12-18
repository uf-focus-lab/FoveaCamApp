// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Homography feeder: the ~200 Hz timer that pushes H(mirror pose at now) into
// an L/R homography undistort brick. Fake timers + injected poseAt/clock/push:
// cadence, query-time stamping, the modelled mirror (not the command) as the
// source, null H or no pose = no push, and stop-on-dispose.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Pose } from "core/Motion";
import {
  conversionComputeH,
  mirrorVoltsAt,
  startHomographyFeeder,
  type ComputeH,
  type PushHomography,
} from "@orchestrator/homography-feeder";

vi.mock("@orchestrator/motion-node", () => ({ motionNode: () => ({ poseAt: () => null }) }));

const eye = (command: number, mirror: number | null) => ({
  d: { x: 0, y: 0 },
  volts: { x: command, y: command },
  rate: { x: 0, y: 0 },
  held: false,
  mirror: mirror === null ? null : { d: { x: 0, y: 0 }, volts: { x: mirror, y: -mirror }, rate: { x: 0, y: 0 } },
});
const POSE: Pose = { controllerUs: 0n, left: eye(9, 0.1), right: eye(9, -0.1) } as unknown as Pose;

const H9 = (v: number) => Float64Array.of(v, 0, 0, 0, v, 0, 0, 0, 1);

function harness(opts?: {
  computeH?: ComputeH;
  poseAt?: (ns: bigint) => Pose | null;
}) {
  let nowNs = 1_000_000n;
  const pushes: { pipeId: string; hostNs: bigint; h: Float64Array }[] = [];
  const push: PushHomography = vi.fn((pipeId, hostNs, h) => {
    pushes.push({ pipeId, hostNs, h });
    return true;
  });
  const queried: bigint[] = [];
  const mirrors: Array<{ left: { x: number; y: number }; right: { x: number; y: number } }> = [];
  const stop = startHomographyFeeder({
    pipeId: "camera/SNL/undistort",
    side: "L",
    computeH: opts?.computeH ?? ((mirror) => (mirrors.push(mirror), H9(2))),
    push,
    intervalMs: 5,
    poseAt: (ns) => (queried.push(ns), (opts?.poseAt ?? (() => POSE))(ns)),
    now: () => (nowNs += 5_000_000n),
  });
  return { stop, push, pushes, queried, mirrors };
}

describe("homography feeder (L/R bricks)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("pushes at the timer cadence, stamped with the time the pose was taken at", () => {
    const h = harness();
    expect(h.push).not.toHaveBeenCalled();
    vi.advanceTimersByTime(25);
    expect(h.pushes).toHaveLength(5);
    const first = h.pushes[0]!;
    expect(first.pipeId).toBe("camera/SNL/undistort");
    expect(h.queried[0]).toBe(6_000_000n);
    expect(first.hostNs).toBe(6_000_000n);
    expect(Array.from(first.h)).toEqual(Array.from(H9(2)));
    h.stop();
  });

  it("feeds the modelled mirror pose, not the command", () => {
    const h = harness();
    vi.advanceTimersByTime(5);
    expect(h.mirrors[0]).toEqual({ left: { x: 0.1, y: -0.1 }, right: { x: -0.1, y: 0.1 } });
    h.stop();
  });

  it("computeH returning null = NO push (brick passes through, honest)", () => {
    const h = harness({ computeH: () => null });
    vi.advanceTimersByTime(50);
    expect(h.push).not.toHaveBeenCalled();
    h.stop();
  });

  it("no pose, or an eye without a planned mirror pose = NO push", () => {
    const none = harness({ poseAt: () => null });
    vi.advanceTimersByTime(50);
    expect(none.push).not.toHaveBeenCalled();
    none.stop();
    const half = harness({ poseAt: () => ({ ...POSE, right: eye(9, null) }) as unknown as Pose });
    vi.advanceTimersByTime(50);
    expect(half.push).not.toHaveBeenCalled();
    half.stop();
  });

  it("mirrorVoltsAt reads both eyes' mirror volts", () => {
    expect(mirrorVoltsAt(() => POSE, 0n)).toEqual({ left: { x: 0.1, y: -0.1 }, right: { x: -0.1, y: 0.1 } });
    expect(mirrorVoltsAt(() => null, 0n)).toBeNull();
  });

  it("stop() halts the feed (idempotent)", () => {
    const h = harness();
    vi.advanceTimersByTime(10);
    expect(h.pushes).toHaveLength(2);
    h.stop();
    h.stop(); // second call is a no-op
    vi.advanceTimersByTime(50);
    expect(h.pushes).toHaveLength(2);
  });

  it("conversionComputeH derives per side via A2H(V2A(volts))", () => {
    const calls: string[] = [];
    const conv = {
      V2A: {
        L: (v: { x: number; y: number }) => (calls.push(`V2A.L(${v.x})`), { x: v.x * 2, y: v.y * 2 }),
        R: (v: { x: number; y: number }) => (calls.push(`V2A.R(${v.x})`), { x: v.x * 3, y: v.y * 3 }),
      },
      A2H: {
        L: (a: { x: number; y: number }) => (calls.push(`A2H.L(${a.x})`), H9(a.x)),
        R: (a: { x: number; y: number }) => (calls.push(`A2H.R(${a.x})`), H9(a.x)),
      },
    } as never;
    const computeH = conversionComputeH(conv);
    const mirror = { left: { x: 1, y: 0 }, right: { x: 5, y: 0 } };
    const hl = computeH(mirror, "L")!;
    expect(calls).toEqual(["V2A.L(1)", "A2H.L(2)"]); // left volts, chained
    expect(hl[0]).toBe(2);
    calls.length = 0;
    const hr = computeH(mirror, "R")!;
    expect(calls).toEqual(["V2A.R(5)", "A2H.R(15)"]); // right volts, chained
    expect(hr[0]).toBe(15);
  });
});
