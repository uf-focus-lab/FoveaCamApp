// The nodes one self-calibration composes, their teardown order, and how
// answers are matched to requests.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TileMatchAnswer, TileMatchRequest } from "@lib/tile-match";
import { nodeId } from "@lib/orchestrator/graph-contract";

const w = vi.hoisted(() => ({
  log: [] as string[],
  workers: [] as { emit(answer: unknown): void; sent: { request: unknown }[]; params: Record<string, unknown> }[],
  failAt: -1,
}));
vi.mock("@orchestrator/vision-worker-host", () => ({
  createVisionWorker: ({ params, pipes }: { params: Record<string, unknown>; pipes: { role: string; shmName: string }[] }, onResult: (r: { values: unknown }) => void) => {
    const n = w.workers.length;
    if (n === w.failAt) throw new Error("no worker");
    const worker = { emit: (values: unknown) => onResult({ values }), sent: [] as { request: unknown }[], params };
    w.workers.push(worker);
    w.log.push(`+worker${n} ${pipes.map((pipe) => pipe.role)}`);
    return { sendParams: (p: { request: unknown }) => worker.sent.push(p), terminate: () => w.log.push(`-worker${n}`),
      workload: () => (n ? null : { outputs: { result: { serviceMs: { count: 6, mean: 20, max: 31 } } } }) };
  },
}));
import { graphReport, setGraph, type GraphApi } from "@orchestrator/graph";
import { memoryGraph } from "./helpers/memory-graph";
import { createTileMatcher, searchRect } from "@modules/calibrate-drift/tile-matcher";

const camera = (serial: string) => ({ serial, getFeatureInt: (f: string) => (f === "Width" ? 1440 : 1080) });
const triple = { leases: { L: { camera: camera("l") }, C: { camera: camera("c") }, R: { camera: camera("r") } }, undistort: { calibration: {} } };
const make = (over: object = {}) => createTileMatcher({ ...triple, ...over } as never, { L: 9, R: 9 });
const strip = nodeId.slice("c", "drift-strip");
const ids = () => graphReport().map((row) => row.id);

const ask = { homography: [1, 0, 0, 0, 1, 0, 0, 0, 1], look: { x: [600, 640], y: [500, 540] } as TileMatchRequest["look"] };
const asks = { L: ask, R: ask };
const options = { tiles: true, frames: 2, skip: 1 };
const reply = (epoch: number): TileMatchAnswer => ({ epoch, frame: null, tiles: [] });
const asked = (n: number) => w.workers[n]!.sent.at(-1)!.request as TileMatchRequest;

beforeEach(() => {
  w.log.length = w.workers.length = 0;
  const memory: GraphApi = memoryGraph();
  setGraph({
    ...memory,
    apply(owner, description) {
      if (!Object.keys(description).length) w.log.push("-graph");
      return memory.apply(owner, description);
    },
  });
  w.failAt = -1;
});

afterEach(() => setGraph(memoryGraph()));

describe("the match nodes of a self-calibration", () => {
  it("read each raw fovea and the scaled strip, and end before the graph they read", () => {
    const matcher = make();
    expect(w.log).toEqual(["+worker0 fovea,wide", "+worker1 fovea,wide"]);
    expect(matcher.matchMs()).toEqual({ L: { count: 6, mean: 20, max: 31 }, R: null });
    expect(w.workers[0]!.params).toEqual({ kind: "tile-match", foveaSize: { width: 1440, height: 1080 }, wideScale: 3 });
    const inputs = (id: string) => graphReport().find((row) => row.id === id)!.inputs.map((input) => input.from);
    expect(inputs(nodeId.win("calibrate-drift", "match", "L"))).toEqual([nodeId.scale(nodeId.convert("l"), "drift-tiles"), nodeId.scale(strip, "match")]);
    expect(inputs(strip)).toEqual([nodeId.undistort("c")]);
    w.log.length = 0;
    matcher.close();
    expect(w.log).toEqual(["-worker1", "-worker0", "-graph"]);
    expect(ids()).toEqual([]);
    w.log.length = 0;
    matcher.close();
    expect(w.log).toEqual([]);
  });

  it("leave nothing behind when one cannot be made", () => {
    w.failAt = 1;
    expect(() => make()).toThrow("no worker");
    expect(w.log).toEqual(["+worker0 fovea,wide", "-worker0", "-graph"]);
    expect(ids()).toEqual([]);
    expect(() => make({ undistort: null })).toThrow(expect.objectContaining({ code: "not_ready" }));
  });

  it("resolve once both eyes answered this request, whatever an older one still sends", async () => {
    const matcher = make(), first = new AbortController();
    const dropped = matcher.match(asks, options, first.signal);
    first.abort();
    await expect(dropped).rejects.toBeDefined();
    const pending = matcher.match(asks, options, new AbortController().signal);
    const { epoch } = asked(0);
    expect(asked(1)).toEqual({ epoch, ...ask, ...options });
    w.workers[0]!.emit(reply(epoch - 1));
    for (let i = 0; i < 3; i++) w.workers[0]!.emit(reply(epoch));
    w.workers[1]!.emit(reply(epoch));
    w.workers[1]!.emit(reply(epoch));
    const { L, R } = await pending;
    expect([L.length, R.length]).toEqual([2, 2]);
    expect(asked(0)).toBeNull();
  });

  it("name the eye that stays silent", async () => {
    vi.useFakeTimers();
    try {
      const pending = expect(make().match(asks, options, new AbortController().signal)).rejects.toMatchObject({ code: "no_frames", message: expect.stringContaining("from R within") });
      const { epoch } = asked(0);
      w.workers[0]!.emit(reply(epoch));
      w.workers[0]!.emit(reply(epoch));
      await vi.advanceTimersByTimeAsync(10_000);
      await pending;
    } finally {
      vi.useRealTimers();
    }
  });

  it("cut the wide block that holds both searches, inside the frame", () => {
    const wide = { width: 1440, height: 1080 }, half = { width: 80, height: 60 };
    expect(searchRect([{ x: [600.4, 640], y: [500, 540] }, { x: [560, 610], y: [505, 548.2] }], half, wide)).toEqual({ x: 456, y: 416, width: 288, height: 217 });
    expect(searchRect([{ x: [-50, 20], y: [1000, 1100] }], half, wide)).toEqual({ x: 0, y: 916, width: 124, height: 164 });
    const beyond = searchRect([{ x: [3000, 3100], y: [-900, -800] }], half, wide);
    expect(beyond.x).toBeLessThan(1440);
    expect(beyond.width).toBeGreaterThan(0);
    expect(beyond.height).toBeGreaterThan(0);
  });
});
