// The nodes one self-calibration composes, their teardown order, and how
// answers are matched to requests, with recording fakes for every seam.

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TileMatchAnswer, TileMatchRequest } from "@lib/tile-match";
import { nodeId } from "@lib/orchestrator/graph-contract";

const w = vi.hoisted(() => ({
  log: [] as string[],
  workers: [] as { emit(answer: unknown): void; sent: { request: unknown }[]; params: Record<string, unknown> }[],
  failAt: "",
}));
vi.mock("@orchestrator/vision-worker-host", () => ({
  createVisionWorker: ({ params }: { params: Record<string, unknown> }, onResult: (r: { values: unknown }) => void) => {
    const n = w.workers.length;
    const worker = { emit: (values: unknown) => onResult({ values }), sent: [] as { request: unknown }[], params };
    w.workers.push(worker);
    w.log.push(`+worker${n}`);
    return { sendParams: (p: { request: unknown }) => worker.sent.push(p), terminate: () => w.log.push(`-worker${n}`),
      workload: () => (n ? null : { outputs: { result: { serviceMs: { count: 6, mean: 20, max: 31 } } } }) };
  },
}));
vi.mock("@orchestrator/graph-topology", () => ({ registerGraphWiring: () => () => w.log.push("-wiring") }));

import { createTileMatcher, searchRect } from "@modules/calibrate-drift/tile-matcher";

const camera = (serial: string) => ({ serial, getFeatureInt: (f: string) => (f === "Width" ? 1440 : 1080) });
const steered: unknown[] = [];
function seams() {
  const seam = (kind: string) => ({
    advertise: () => 1, unadvertise: () => {},
    attach: (_: string, pipe: string) => {
      if (w.failAt && pipe.includes(w.failAt)) throw new Error("no ring");
      w.log.push(`+${kind}`);
    },
    detach: () => w.log.push(`-${kind}`),
    steer: (_: string, rect: unknown) => steered.push(rect),
  });
  return { undistort: seam("undistort"), slice: seam("slice"), scale: seam("scale") } as never;
}
const triple = { leases: { L: { camera: camera("l") }, C: { camera: camera("c") }, R: { camera: camera("r") } }, undistort: { calibration: {} } };
const broker = { connect: () => ({ shmName: "/x", spec: { channels: 4, bytesPerFrame: 1 } }), disconnect: () => w.log.push("-reader") };
const make = (over: object = {}) => createTileMatcher({ ...triple, ...over } as never, { L: 9, R: 9 }, broker as never, seams());

const ask = { homography: [1, 0, 0, 0, 1, 0, 0, 0, 1], look: { x: [600, 640], y: [500, 540] } as TileMatchRequest["look"] };
const asks = { L: ask, R: ask };
const options = { tiles: true, frames: 2, skip: 1 };
const reply = (epoch: number): TileMatchAnswer => ({ epoch, frame: null, tiles: [] });
const asked = (n: number) => w.workers[n]!.sent.at(-1)!.request as TileMatchRequest;

beforeEach(() => {
  w.log.length = w.workers.length = steered.length = 0;
  w.failAt = "";
});

describe("the match nodes of a self-calibration", () => {
  it("compose source first and retire consumers first", () => {
    const matcher = make();
    expect(w.log).toEqual(["+undistort", "+slice", "+scale", "+scale", "+worker0", "+scale", "+worker1"]);
    expect(matcher.matchMs()).toEqual({ L: { count: 6, mean: 20, max: 31 }, R: null });
    expect(w.workers[0]!.params).toEqual({ kind: "tile-match", foveaSize: { width: 1440, height: 1080 }, wideScale: 3 });
    w.log.length = 0;
    matcher.close();
    expect(w.log[0]).toBe("-wiring");
    expect(w.log.filter(l => l !== "-reader").slice(1)).toEqual(["-worker1", "-scale", "-worker0", "-scale", "-scale", "-slice", "-undistort"]);
    w.log.length = 0;
    matcher.close();
    expect(w.log).toEqual([]);
  });

  it("leave nothing behind when one cannot be made", () => {
    w.failAt = nodeId.convert("r");
    expect(() => make()).toThrow("no ring");
    const ups = w.log.filter(l => l.startsWith("+")).length, downs = w.log.filter(l => l.startsWith("-") && l !== "-reader").length;
    expect(downs).toBe(ups);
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
