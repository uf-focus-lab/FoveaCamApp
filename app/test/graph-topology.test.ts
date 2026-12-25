// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// `Graph.report()` as the topology the profiler draws.

import { describe, expect, it } from "vitest";
import type { Row } from "core/Graph";
import type { WorkloadSnapshot } from "@lib/orchestrator/stats";
import { graphReport } from "@orchestrator/graph";
import { kindOfId, registerGraphWiring, topologyFold } from "@orchestrator/graph-topology";

const RGBA = { kind: "frame", pixelFormat: "RGBA8", dtype: "U8" } as const;
const load = (utilization = 0.5, rate = 30, over: Partial<WorkloadSnapshot> = {}): WorkloadSnapshot => ({
  name: "meter",
  window: { startedAt: 0, snapshotAt: 1000, uptimeMs: 1000 },
  utilization,
  busyMs: 500,
  inputs: { frame: { count: 40, ratePerSec: 40, maxIntervalMs: 30 } },
  outputs: { shm: { count: 30, ratePerSec: rate, maxIntervalMs: 50 } },
  drops: { total: 2, ratePerSec: 0.1, byReason: {} },
  ...over,
});
const pipe = (id: string, over: Partial<Row> = {}): Row => ({
  id, kind: "convert", transport: "pipe", owners: [], inputs: [], output: RGBA, epoch: 1,
  pipe: { consumers: 0, bytesTotal: 0, readers: [] }, ...over,
});
const service = (id: string, inputs: Row["inputs"], over: Partial<Row> = {}): Row =>
  ({ id, kind: "kernel", transport: "worker", owners: [], inputs, output: null, ...over });

describe("kindOfId", () => {
  it("is the last segment, or the family of a numbered or fovea slot", () => {
    expect(kindOfId("camera/123/convert")).toBe("convert");
    expect(kindOfId("camera/123/undistort/fovea/2")).toBe("fovea");
    expect(kindOfId("camera/123/undistort/fovea/a")).toBe("fovea");
    expect(kindOfId("camera/123/convert@Mono8")).toBe("convert");
  });
});

describe("topologyFold", () => {
  it("draws every row, its inputs as edges and its own or its workload's meter", () => {
    const fold = topologyFold();
    const rows = [pipe("camera/1/convert", { stats: load(0.95, 60) as Row["stats"] }), service("win/x", [{ from: "camera/1/convert", port: "frame", type: RGBA }])];
    const t = fold(rows, { "win/x": load(0.9, 35) }, 5);
    expect(t).toMatchObject({ seq: 1, at: 5 });
    expect(t.nodes.find((n) => n.id === "camera/1/convert")!.stats).toMatchObject({ saturated: true, ratePerSec: 60 });
    expect(t.nodes.find((n) => n.id === "win/x")!.stats?.utilization).toBe(0.9);
    // A pipe input is latest-wins unless the reader says otherwise.
    expect(t.edges[0]).toMatchObject({
      from: "camera/1/convert", to: "win/x", port: "frame", lossy: true, dropPerSec: 20,
      tx: { hz: 60, maxIntervalMs: 50 }, rx: { hz: 40, maxIntervalMs: 30 },
    });
    expect(fold(rows, {}).seq).toBe(2);
  });

  it("shows a lossless input's queue instead of drops, the link's own first", () => {
    const queue = { depth: 3, highWater: 6, capacity: 8 };
    const edge = (over: object, stats: WorkloadSnapshot) =>
      topologyFold()([pipe("a", { stats: load() as Row["stats"] }), service("b", [{ from: "a", port: "frame", type: RGBA, ...over }])], { b: stats }).edges[0]!;
    expect(edge({ lossy: false }, load(0.5, 30, { queue }))).toMatchObject({ queue });
    expect(edge({ lossy: false }, load(0.5, 30, { queue }))).not.toHaveProperty("dropPerSec");
    expect(edge({ lossy: false, queue: { highWater: 1, capacity: 2 } }, load(0.5, 30, { queue })).queue).toEqual({ highWater: 1, capacity: 2 });
    expect(edge({ lossy: true }, load(0.5, 30, { queue }))).not.toHaveProperty("queue");
  });

  it("gives an edge into a node that meters no inputs no receive rate", () => {
    const t = topologyFold()([service("pid", []), service("controller", [{ from: "pid", port: "volt", type: { kind: "analysis", schema: "pid" } }])],
      { pid: load(0.1, 25), controller: load(0.2, 40, { inputs: {} }) });
    expect(t.edges[0]!.tx?.hz).toBe(25);
    expect(t.edges[0]).not.toHaveProperty("rx");
  });

  it("draws one sink for the readers the graph does not name, with the bytes they take", () => {
    const fold = topologyFold();
    const row = (bytesTotal: number, epoch = 1) => [pipe("p", { epoch, pipe: { consumers: 3, bytesTotal, readers: [{ by: "recorder", maxHz: 0 }, { by: "", maxHz: 60 }] } })];
    fold(row(1000), {}, 1000);
    const t = fold(row(3000), {}, 2000);
    expect(t.nodes.map((n) => n.id)).toEqual(["p", "p/consumers"]);
    expect(t.edges[0]).toMatchObject({ to: "p/consumers", consumers: 2, bytesPerSec: 2000, lossy: true });
    expect(fold(row(5000, 2), {}, 3000).edges[0]!.bytesPerSec).toBeUndefined();
  });

  it("names cameras by the label their owner gave", () => {
    const camera = { id: "camera/77", kind: "camera", transport: "native", owners: [], inputs: [], output: null, label: "L" } satisfies Row;
    expect(topologyFold()([camera], {}).roles).toEqual({ "77": "L" });
    expect(topologyFold()([{ ...camera, label: undefined }], {})).not.toHaveProperty("roles");
  });
});

describe("registerGraphWiring", () => {
  it("draws nodes and the edges into them or into others until it is removed", () => {
    const type = { kind: "track" } as const;
    const remove = registerGraphWiring({
      nodes: [{ id: "kcf", kind: "kcf", output: type, transport: "native" }],
      edges: [{ from: "camera/1", to: "kcf", port: "in", type }, { from: "kcf", to: "pid", port: "track", type }],
    });
    expect(graphReport()).toMatchObject([
      { id: "kcf", kind: "kcf", inputs: [{ from: "camera/1", port: "in" }] },
      { id: "pid", kind: "", inputs: [{ from: "kcf", port: "track" }] },
    ]);
    remove();
    expect(graphReport()).toEqual([]);
  });
});
