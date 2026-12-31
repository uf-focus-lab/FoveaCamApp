// `@src/profiler/workload-view` — the pure snapshot→view-model transform
// behind the profiler's uniform workload sections. Pure data-in/data-out:
// time comes from the snapshots' own
// `window.snapshotAt`, so no fake timers are needed.

import { describe, expect, it } from "vitest";
import type { WorkloadSnapshot } from "@lib/orchestrator/contracts";
import {
  ageTitle,
  inOrder,
  shortName,
  sortedNames,
  stateOf,
  UTILIZATION_HIGH,
  UTILIZATION_WARN,
  utilizationLevel,
  workloadRows,
} from "@src/profiler/workload-view";

function snap(over: Partial<WorkloadSnapshot> = {}): WorkloadSnapshot {
  return {
    name: "w",
    window: { startedAt: 0, snapshotAt: 1000, uptimeMs: 1000 },
    utilization: 0.5,
    busyMs: 500,
    inputs: {},
    outputs: {},
    drops: { total: 0, ratePerSec: 0, byReason: {} },
    ...over,
  };
}

describe("workloadRows — fallback (first tick, no previous snapshot)", () => {
  it("uses the meter's own cumulative utilization and rates, flagged interval=false", () => {
    const rows = workloadRows(
      {
        w: snap({
          utilization: 0.25,
          inputs: { camera: { count: 30, ratePerSec: 30 } },
          outputs: { shm: { count: 29, ratePerSec: 29 } },
        }),
      },
      null,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].interval).toBe(false);
    expect(rows[0].utilization).toBe(0.25);
    expect(rows[0].inputs).toEqual([
      { name: "camera", count: 30, ratePerSec: 30, maxIntervalMs: 0, stalled: false },
    ]);
    expect(rows[0].outputs).toEqual([
      { name: "shm", count: 29, ratePerSec: 29, maxIntervalMs: 0, stalled: false },
    ]);
  });

  it("clamps a defensive out-of-range cumulative utilization into [0, 1]", () => {
    const rows = workloadRows({ w: snap({ utilization: 1.7 }) }, null);
    expect(rows[0].utilization).toBe(1);
  });
});

describe("workloadRows — interval diff against the previous tick", () => {
  const prev = {
    w: snap({
      window: { startedAt: 0, snapshotAt: 10_000, uptimeMs: 10_000 },
      busyMs: 9000, // 90% cumulative — but the *last tick* is what we want
      utilization: 0.9,
      inputs: { camera: { count: 100, ratePerSec: 10 } },
      outputs: { shm: { count: 90, ratePerSec: 9 } },
      drops: { total: 10, ratePerSec: 1, byReason: { coalesced: 10 } },
    }),
  };
  const cur = {
    w: snap({
      window: { startedAt: 0, snapshotAt: 12_000, uptimeMs: 12_000 },
      busyMs: 9200, // +200ms busy over a 2000ms tick → 10% interval
      utilization: 9200 / 12_000,
      inputs: { camera: { count: 160, ratePerSec: 160 / 12 } },
      outputs: { shm: { count: 148, ratePerSec: 148 / 12 } },
      drops: { total: 12, ratePerSec: 1, byReason: { coalesced: 11, backpressure: 1 } },
    }),
  };

  it("derives interval utilization and per-name rates from the count/busy deltas", () => {
    const [row] = workloadRows(cur, prev);
    expect(row.interval).toBe(true);
    expect(row.utilization).toBeCloseTo(0.1, 5); // 200ms / 2000ms, not 76% cumulative
    expect(row.inputs).toEqual([
      { name: "camera", count: 160, ratePerSec: 30, maxIntervalMs: 0, stalled: false }, // 60 / 2s
    ]);
    expect(row.outputs).toEqual([
      { name: "shm", count: 148, ratePerSec: 29, maxIntervalMs: 0, stalled: false }, // 58 / 2s
    ]);
    expect(row.drops.ratePerSec).toBeCloseTo(1, 5); // 2 drops / 2s
    expect(row.drops.total).toBe(12);
  });

  it("sorts drop reasons by count descending", () => {
    const [row] = workloadRows(cur, prev);
    expect(row.drops.byReason).toEqual([
      { reason: "coalesced", count: 11 },
      { reason: "backpressure", count: 1 },
    ]);
  });

  it("treats an input name that first appears mid-flight as diffed against 0", () => {
    const cur2 = {
      w: snap({
        window: { startedAt: 0, snapshotAt: 12_000, uptimeMs: 12_000 },
        inputs: { camera: { count: 160, ratePerSec: 0 }, late: { count: 4, ratePerSec: 0 } },
      }),
    };
    const [row] = workloadRows(cur2, prev);
    expect(row.inputs.find((r) => r.name === "late")).toEqual({
      name: "late",
      count: 4,
      ratePerSec: 2, // 4 / 2s — its whole count landed within the window
      maxIntervalMs: 0,
      stalled: false,
    });
  });
});

describe("workloadRows — registration boundaries", () => {
  it("falls back to cumulative when the meter re-registered (startedAt changed)", () => {
    const prev = { w: snap({ window: { startedAt: 0, snapshotAt: 5000, uptimeMs: 5000 }, busyMs: 4000 }) };
    const cur = {
      w: snap({
        window: { startedAt: 6000, snapshotAt: 7000, uptimeMs: 1000 }, // fresh registration
        busyMs: 100,
        utilization: 0.1,
      }),
    };
    const [row] = workloadRows(cur, prev);
    expect(row.interval).toBe(false); // diffing across the reset would go negative
    expect(row.utilization).toBeCloseTo(0.1, 5);
  });

  it("falls back to cumulative when no wall-clock time elapsed between ticks", () => {
    const same = { w: snap() };
    const [row] = workloadRows(same, same);
    expect(row.interval).toBe(false);
    expect(row.utilization).toBe(0.5);
  });

  it("drops disposed workloads and keeps rows sorted by name", () => {
    const prev = { gone: snap({ name: "gone" }), b: snap({ name: "b" }) };
    const cur = { b: snap({ name: "b" }), a: snap({ name: "a" }) };
    const rows = workloadRows(cur, prev);
    expect(rows.map((r) => r.name)).toEqual(["a", "b"]);
  });

  it("clamps a negative delta (counter anomaly) to a zero rate instead of going negative", () => {
    const prev = { w: snap({ inputs: { camera: { count: 50, ratePerSec: 5 } } }) };
    const cur = {
      w: snap({
        window: { startedAt: 0, snapshotAt: 2000, uptimeMs: 2000 },
        inputs: { camera: { count: 40, ratePerSec: 4 } },
      }),
    };
    const [row] = workloadRows(cur, prev);
    expect(row.inputs[0].ratePerSec).toBe(0);
  });
});

describe("utilizationLevel — the meter's status tint thresholds", () => {
  it("maps utilization to ok/warn/high at the exported thresholds", () => {
    expect(utilizationLevel(0)).toBe("ok");
    expect(utilizationLevel(UTILIZATION_WARN - 0.001)).toBe("ok");
    expect(utilizationLevel(UTILIZATION_WARN)).toBe("warn");
    expect(utilizationLevel(UTILIZATION_HIGH - 0.001)).toBe("warn");
    expect(utilizationLevel(UTILIZATION_HIGH)).toBe("high");
    expect(utilizationLevel(1)).toBe("high");
  });
});

describe("workloadRows — maxIntervalMs + stall highlight", () => {
  it("passes maxIntervalMs through and flags a stall (gap > 2× nominal period)", () => {
    const [row] = workloadRows(
      {
        w: snap({
          // 50/s → 20 ms period → 2× = 40 ms. 60 ms gap stalls; 25 ms is healthy.
          inputs: { cam: { count: 100, ratePerSec: 50, maxIntervalMs: 60 } },
          outputs: { shm: { count: 100, ratePerSec: 50, maxIntervalMs: 25 } },
        }),
      },
      null,
    );
    expect(row.inputs[0]).toMatchObject({ maxIntervalMs: 60, stalled: true });
    expect(row.outputs[0]).toMatchObject({ maxIntervalMs: 25, stalled: false });
  });

  it("never flags a zero-rate stream (undefined nominal period) as stalled", () => {
    const [row] = workloadRows(
      { w: snap({ inputs: { idle: { count: 0, ratePerSec: 0, maxIntervalMs: 5000 } } }) },
      null,
    );
    expect(row.inputs[0].stalled).toBe(false);
  });
});

describe("workloadRows — dispatch and frame age", () => {
  const copy = (count: number, mb: number, ms: number) => ({ count, bytes: mb * 1e6, ms });
  const before = snap({
    dispatch: { frames: 10, taps: 10, totalMs: 30, waitMs: 0, tap: copy(10, 60, 20), ring: copy(0, 0, 0), record: copy(0, 0, 0) },
    frameAge: { count: 10, lastMs: 9, meanMs: 9, maxMs: 40 },
  });
  const after = snap({
    window: { startedAt: 0, snapshotAt: 2000, uptimeMs: 2000 },
    dispatch: { frames: 20, taps: 40, totalMs: 50, waitMs: 5, tap: copy(20, 120, 32), ring: copy(10, 60, 4), record: copy(0, 0, 0) },
    frameAge: { count: 20, lastMs: 3, meanMs: 6, maxMs: 40 },
  });

  it("reads per frame over the interval", () => {
    const [row] = workloadRows({ w: after }, { w: before });
    expect(row!.dispatch).toEqual({
      ms: 2,
      waitMs: 0.5,
      taps: 3,
      copies: [
        { to: "tap", count: 1, bytes: 6e6, ms: 1.2 },
        { to: "ring", count: 1, bytes: 6e6, ms: 0.4 },
      ],
    });
    expect(row!.frameAge).toEqual({ lastMs: 3, maxMs: 40 });
  });

  it("shows nothing for a producer that stood still, and no max below the newest age", () => {
    const parked = snap({ ...after, window: { startedAt: 0, snapshotAt: 3000, uptimeMs: 3000 } });
    expect(workloadRows({ w: parked }, { w: after })[0]).toMatchObject({ dispatch: null, frameAge: null });
    const age = (lastMs: number, maxMs: number) =>
      workloadRows({ w: snap({ frameAge: { count: 1, lastMs, meanMs: lastMs, maxMs } }) }, null)[0]!.frameAge;
    expect(age(9, 0)).toEqual({ lastMs: 9, maxMs: 9 });
    expect(age(-0.4, 0)).toEqual({ lastMs: -0.4, maxMs: 0 });
  });

  it("falls back to the whole registration, and to nothing without a dispatch", () => {
    expect(workloadRows({ w: before }, null)[0]!.dispatch).toMatchObject({ ms: 3, copies: [{ to: "tap", count: 1, bytes: 6e6 }] });
    expect(workloadRows({ w: snap() }, null)[0]).toMatchObject({ dispatch: null, frameAge: null });
  });
});

describe("the workloads table", () => {
  const none = { count: 0, bytes: 0, ms: 0 };
  const dispatch = (frames: number, totalMs: number) => ({ frames, taps: 0, totalMs, waitMs: 0, tap: none, ring: none, record: none });
  const row = (over: Partial<WorkloadSnapshot>, parked: string[] = []) =>
    workloadRows({ w: snap(over) }, null, new Map(parked.map((id) => [id, { state: "parked" }])))[0]!;

  it("calls a thread saturated when its work and its dispatch together take it", () => {
    const copying = row({ utilization: 0.3, dispatch: dispatch(10, 650) });
    expect(copying).toMatchObject({ busy: 0.3, dispatching: 0.65, utilization: 0.95 });
    expect(stateOf(copying)).toBe("saturated");
    expect(stateOf(row({ utilization: 0.3, dispatch: dispatch(10, 100) }))).toBe("running");
  });

  it("names a node whose input went away, and what it says is wrong", () => {
    const [starved] = workloadRows({ w: snap({}) }, null, new Map([["w", { state: "starved", error: "starved: no aim for 412 ms" }]]));
    expect(stateOf(starved!)).toBe("starved");
    expect(starved!.note).toBe("starved: no aim for 412 ms");
  });

  it("says a producer is parked, never stalled, however long its gap grows", () => {
    const quiet = { outputs: { shm: { count: 100, ratePerSec: 50, maxIntervalMs: 60_000 } } };
    const since = { w: snap({ ...quiet, window: { startedAt: 0, snapshotAt: 0, uptimeMs: 1 } }) }, now = { w: snap({ ...quiet, window: { startedAt: 0, snapshotAt: 1000, uptimeMs: 1001 } }) };
    expect(stateOf(workloadRows(now, since)[0]!)).toBe("stalled");
    expect(row(quiet)).toMatchObject({ stalled: true });
    expect(stateOf(row(quiet)), "one long gap, frames coming again").toBe("running");
    const parked = row(quiet, ["w"]);
    expect(stateOf(parked)).toBe("parked");
    expect(parked.outputs[0]!.stalled).toBe(false);
    expect(ageTitle(parked)).toContain("Parked");
  });

  it("calls a node stalled only when none of its streams moves", () => {
    const at = (snapshotAt: number, outputs: number) => ({ w: snap({
      window: { startedAt: 0, snapshotAt, uptimeMs: snapshotAt + 1 },
      inputs: { command: { count: 40, ratePerSec: 20, maxIntervalMs: 17_129 } },
      outputs: { state: { count: outputs, ratePerSec: 60, maxIntervalMs: 20 } },
    }) });
    expect(stateOf(workloadRows(at(1000, 160), at(0, 100))[0]!)).toBe("running");
    expect(stateOf(workloadRows(at(1000, 100), at(0, 100))[0]!)).toBe("stalled");
  });

  it("tells a missing timestamp from a producer that makes nothing", () => {
    expect(ageTitle(row({ dispatch: dispatch(3, 1) }))).toContain("stamped on the host's clock");
    expect(ageTitle(row({}))).toContain("No frame");
  });

  it("keeps the camera and the end of a long path", () => {
    expect(["camera/24155467/undistort/slice/scope-strip/scale/match", "camera/24155467/convert", "stereo/scope"].map((name) => shortName(name)))
      .toEqual([{ head: "24155467/…/scale/", tail: "match" }, { head: "24155467/", tail: "convert" }, { head: "stereo/", tail: "scope" }]);
  });

  it("names a camera by its role where that is known", () => {
    expect(shortName("camera/24155467/convert", { 24155467: "L" })).toEqual({ head: "Left Fovea/", tail: "convert" });
    expect(shortName("camera/24155467", { 24155467: "C" })).toEqual({ head: "", tail: "Center Wide" });
    expect(shortName("camera/24155467", { 1: "C" })).toEqual({ head: "", tail: "24155467" });
  });

  it("holds its order while the numbers move, and puts new producers last", () => {
    const at = (loads: Record<string, number>) => workloadRows(Object.fromEntries(Object.entries(loads).map(([name, utilization]) => [name, snap({ name, utilization })])), null);
    const names = (rows: { name: string }[]) => rows.map(({ name }) => name);
    const order = sortedNames(at({ a: 0.1, b: 0.8, c: 0.4 }), "load", true);
    expect(order).toEqual(["b", "c", "a"]);
    expect(names(inOrder(at({ a: 0.9, b: 0.2, c: 0.3, aa: 0.5 }), order))).toEqual(["b", "c", "a", "aa"]);
    expect(names(inOrder(at({ c: 0.9, a: 0.2 }), []))).toEqual(["a", "c"]);
  });
});
