import { describe, expect, it } from "vitest";
import { effectScope, nextTick, reactive, ref } from "vue";
import type { Pose } from "core/Motion";
import type { Session } from "@lib/orchestrator/client";
import type { MultiFoveaContract, TargetExposure } from "@modules/multi-fovea/contract";
import { buildScope, scopeLimit, timeTraces, xyTraces } from "@modules/multi-fovea/mirror-scope";
import { OVERLAY_PINNED, useMirrorPaths, useMirrorScope } from "@modules/multi-fovea/mirror-paths";

const T0 = 1_700_000_000_000_000_000n;
const us = (n: number) => T0 + BigInt(n * 1000);

function exposure(id: string, openUs: number, closeUs: number, intendedX: number, status = "Ok"): TargetExposure {
  const eye = { riseNs: us(openUs), fallNs: us(closeUs), intended: { angles: { x: 0, y: 0 }, volts: { x: intendedX, y: -1 } } };
  return {
    id, revision: 1, eyes: ["L"], paired: false,
    record: { status, triggerNs: us(openUs - 50), releaseNs: us(closeUs + 50), left: eye, right: null },
  } as unknown as TargetExposure;
}

/** L ramps 1 V per ms from the tour's first window; R has no plan. */
const poseAt = (ns: bigint): Pose => {
  const v = Number(ns - T0) / 1e6;
  const eye = { volts: { x: v, y: -v / 2 }, mirror: { volts: { x: v - 0.1, y: -v / 2 } } };
  return { controllerUs: 0, left: eye, right: null } as unknown as Pose;
};

describe("mirror scope", () => {
  // Two targets, a 4 ms loop: A at 0 and 4 ms, B at 2 ms.
  const exposures = [exposure("A", 0, 500, 0.2), exposure("B", 2000, 2400, 2.2, "OffPath"), exposure("A", 4000, 4500, 4.2)];

  it("spans the newest tour loop and samples the planned path across transfers", () => {
    const scope = buildScope(exposures, poseAt, 41)!;
    expect(scope.spanUs).toBeGreaterThanOrEqual(4000);
    expect(scope.spanUs).toBeLessThan(4500);
    expect(scope.L.command).toHaveLength(41);
    expect(scope.R.command.every(p => p === null)).toBe(true);
    const end = scope.spanUs - 1;
    const last = scope.windows.find(w => w.id === "A" && w.closeUs > end - 600)!;
    expect(last.closeUs).toBeLessThanOrEqual(scope.spanUs);
    const ramp = scope.L.command.map(p => p!.x);
    expect(ramp.every((v, i) => !i || v > ramp[i - 1])).toBe(true);
    expect(scope.L.mirror[0]!.x).toBeCloseTo(scope.L.command[0]!.x - 0.1);
  });

  it("marks every exposure window in the loop with its reference and status", () => {
    const scope = buildScope(exposures, poseAt, 41)!;
    const b = scope.windows.find(w => w.id === "B")!;
    expect(b.closeUs - b.openUs).toBeCloseTo(400);
    expect(b.intended).toEqual({ x: 2.2, y: -1 });
    expect(b.ok).toBe(false);
    expect(b.status).toBe("OffPath");
    expect(scope.windows.filter(w => w.id === "A").every(w => w.ok)).toBe(true);
  });

  it("draws time traces with windows at their times and references at their volts", () => {
    const scope = buildScope(exposures, poseAt, 41)!;
    const limit = scopeLimit(scope);
    expect(limit).toBe(5);
    const box = { x: 0, y: 0, width: scope.spanUs, height: 2 * limit };
    const traces = timeTraces(scope, "L", limit, box, "B");
    const b = traces.windows.find(w => w.id === "B")!;
    const open = scope.windows.find(w => w.id === "B")!.openUs;
    expect(b.x).toBeCloseTo(open);
    expect(b.width).toBeCloseTo(400);
    expect(b.focus).toBe(true);
    expect(b.intended!.x).toBeCloseTo(limit - 2.2);
    expect(traces.command.x.startsWith("M")).toBe(true);
    expect(traces.command.x.match(/M/g)).toHaveLength(1);
    expect(timeTraces(scope, "R", limit, box).command.x).toBe("");
  });

  it("highlights the exposed stretch of the modelled path on the XY pad", () => {
    const scope = buildScope(exposures, poseAt, 41)!;
    const xy = xyTraces(scope, "L", "A");
    expect(xy.windows).toHaveLength(3);
    expect(xy.windows.every(w => w.exposed.startsWith("M"))).toBe(true);
    expect(xy.windows.filter(w => w.focus).map(w => w.id)).toEqual(["A", "A"]);
    expect(xy.cursor).toEqual(scope.L.mirror.at(-1));
  });

  it("has no scope before any exposure flew", () => {
    expect(buildScope([], poseAt)).toBeNull();
    expect(scopeLimit(null)).toBe(1);
  });
});

describe("trajectory overlay", () => {
  it("shows both eyes' trajectories by default", () => {
    expect(OVERLAY_PINNED).toEqual({ L: true, R: true });
    const session = { telemetry: reactive({ rolling: { phase: "idle", visits: 0, revisions: {} } }), call: async () => ({ L: [], R: [] }) };
    const scope = effectScope();
    const paths = scope.run(() => useMirrorPaths(session as unknown as Session<MultiFoveaContract>))!;
    expect({ ...paths.pinned }).toEqual({ L: true, R: true });
    paths.toggle("L");
    expect(paths.pinned.L).toBe(false);
    scope.stop();
  });
});

describe("tour scope polling", () => {
  it("asks for the scope only while the tour runs and the scope is on screen", async () => {
    const telemetry = reactive({ rolling: { phase: "running" } });
    let calls = 0;
    const session = { telemetry, call: async () => { calls++; return null; } };
    const shown = ref(false);
    const scope = effectScope();
    scope.run(() => useMirrorScope(session as unknown as Session<MultiFoveaContract>, () => shown.value));
    await nextTick();
    expect(calls).toBe(0);
    shown.value = true;
    await nextTick();
    expect(calls).toBe(1);
    scope.stop();
  });
});
