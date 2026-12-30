// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The recorder node is a thin driver over the native brick
// (`core.Recorder.*`), so the host is exercised against a FAKE native seam —
// vitest never loads native core (the brick's own lifecycle is gated by
// core/test/40-recorder-brick.ts). Covered here:
//  - `foldStreamStats` — brick cumulative counters → meter DELTAS + UI stats
//    (the counter shape is identical);
//  - `channelMetadata` — advert → VERBATIM channel metadata;
//  - the host lifecycle: holds, schema-constant plumbing, notice
//    gating, churn (add/remove stream + data channels), finalize mapping, the
//    deadline abort, and the build-failure unwind.

import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  foldStreamStats,
  channelMetadata,
  createRecorderNode,
  RecorderFinalizedError,
  type StreamFold,
  type StreamCounters,
  type FrameNotice,
  type RecorderNative,
  type NativeFinalizeResult,
  type RecordedPipe,
  exposureStreams,
} from "@orchestrator/recorder-node";
import { applyGraph, graphReport, setGraph, type Description } from "@orchestrator/graph";
import { memoryGraph } from "./helpers/memory-graph";
import { outputOf } from "@orchestrator/graph-nodes";
import type { Calibration } from "core/Motion";
import { CALIBRATION_TOPIC, EXPOSURE_TOPIC, TARGETS_TOPIC } from "@orchestrator/recorder/schema";
import { identityCalibration, motionCalibration } from "@lib/motion-calibration";

describe("foldStreamStats (brick counters → meter deltas + UI stats)", () => {
  function fakeMeter() {
    const ingest = vi.fn();
    const emit = vi.fn();
    const drop = vi.fn();
    return { ingest, emit, drop };
  }

  it("folds cumulative counters as deltas and reports per-stream UI stats", () => {
    const meter = fakeMeter();
    const folds = new Map<string, StreamFold>();
    const first: Record<string, StreamCounters> = {
      "left-fovea": { ingested: 10, dropped: 2, droppedQueue: 0, droppedRing: 2, droppedUpstream: 0, written: 8, bytes: 800 },
    };
    let out = foldStreamStats(meter, folds, first);
    expect(meter.ingest).toHaveBeenCalledWith("left-fovea", 10);
    expect(meter.drop).toHaveBeenCalledWith("ring-recycled", 2);
    expect(meter.emit).toHaveBeenCalledWith("written", 8);
    expect(meter.emit).toHaveBeenCalledWith("bytes", 800);
    expect(out["left-fovea"]).toMatchObject({ frames: 8, dropped: 2, bytes: 800 });

    // Second snapshot: only the DELTA is folded into the meter.
    meter.ingest.mockClear();
    meter.emit.mockClear();
    meter.drop.mockClear();
    out = foldStreamStats(meter, folds, {
      "left-fovea": { ingested: 15, dropped: 2, droppedQueue: 0, droppedRing: 2, droppedUpstream: 0, written: 13, bytes: 1300 },
    });
    expect(meter.ingest).toHaveBeenCalledWith("left-fovea", 5);
    expect(meter.emit).toHaveBeenCalledWith("written", 5);
    expect(meter.emit).toHaveBeenCalledWith("bytes", 500);
    expect(meter.drop).not.toHaveBeenCalled(); // no new drops
    expect(out["left-fovea"]).toMatchObject({ frames: 13, dropped: 2, bytes: 1300 });
  });

  it("splits drop attribution into queue-overflow vs ring-recycled meter reasons (F2)", () => {
    const meter = fakeMeter();
    const folds = new Map<string, StreamFold>();
    // A stream with BOTH causes: 3 queue-overflow drops + 4 burst drops
    // (the causes add up to dropped — the pinned invariant).
    let out = foldStreamStats(meter, folds, {
      wide: { ingested: 20, dropped: 7, droppedQueue: 3, droppedRing: 4, droppedUpstream: 0, written: 13, bytes: 1300 },
    });
    expect(meter.drop).toHaveBeenCalledWith("queue-overflow", 3);
    expect(meter.drop).toHaveBeenCalledWith("ring-recycled", 4);
    // The UI stats carry the split so a rig run reads the cause without devtools.
    expect(out.wide).toMatchObject({ frames: 13, dropped: 7, droppedQueue: 3, droppedRing: 4 });

    // Next snapshot: only the queue cause advanced — just that delta is metered.
    meter.drop.mockClear();
    out = foldStreamStats(meter, folds, {
      wide: { ingested: 25, dropped: 9, droppedQueue: 5, droppedRing: 4, droppedUpstream: 0, written: 16, bytes: 1600 },
    });
    expect(meter.drop).toHaveBeenCalledWith("queue-overflow", 2);
    expect(meter.drop).not.toHaveBeenCalledWith("ring-recycled", expect.anything());
    expect(out.wide).toMatchObject({ dropped: 9, droppedQueue: 5, droppedRing: 4 });
  });

  it("names the frames the compressor shed", () => {
    const meter = fakeMeter();
    const out = foldStreamStats(meter, new Map(), {
      wide: { ingested: 20, dropped: 6, droppedQueue: 1, droppedRing: 0, droppedUpstream: 5, written: 14, bytes: 1400 },
    });
    expect(meter.drop.mock.calls).toEqual([["queue-overflow", 1], ["compress-behind", 5]]);
    expect(out.wide).toMatchObject({ frames: 14, dropped: 6, droppedUpstream: 5 });
  });

  it("folds over a GROWING then shrinking-but-retained key set (churn)", () => {
    const meter = fakeMeter();
    const folds = new Map<string, StreamFold>();
    // Snapshot 1: only stream `a`.
    foldStreamStats(meter, folds, { a: { ingested: 5, dropped: 0, droppedQueue: 0, droppedRing: 0, droppedUpstream: 0, written: 5, bytes: 50 } });
    // Snapshot 2: `b` churned IN mid-run (a new key mid-snapshot); `a` unchanged.
    // The brick keeps ended streams in its counters, so a departed stream still
    // appears here with frozen totals — the fold must handle the changing set.
    meter.ingest.mockClear();
    const out = foldStreamStats(meter, folds, {
      a: { ingested: 5, dropped: 0, droppedQueue: 0, droppedRing: 0, droppedUpstream: 0, written: 5, bytes: 50 }, // ended, frozen
      b: { ingested: 3, dropped: 1, droppedQueue: 0, droppedRing: 1, droppedUpstream: 0, written: 2, bytes: 20 }, // newly added
    });
    expect(meter.ingest).toHaveBeenCalledWith("b", 3);
    expect(meter.ingest).not.toHaveBeenCalledWith("a", expect.anything()); // no delta
    expect(out.a).toMatchObject({ frames: 5, bytes: 50 }); // retained truthfully
    expect(out.b).toMatchObject({ frames: 2, dropped: 1, bytes: 20 });
  });

  it("reports each stream's own rate from frames that arrive a poll at a time", () => {
    const folds = new Map<string, StreamFold>();
    const written = (n: number): StreamCounters =>
      ({ ingested: n, dropped: 0, droppedQueue: 0, droppedRing: 0, droppedUpstream: 0, written: n, bytes: n });
    const poll = (atMs: number, left: number, center: number) =>
      foldStreamStats(fakeMeter(), folds, { left: written(left), center: written(center) }, atMs);

    let out = poll(0, 0, 0);
    expect(out.left!.fps).toBe(0);
    for (let t = 250; t <= 5000; t += 250) out = poll(t, Math.floor(t * 0.05), Math.floor(t * 0.12));
    expect(Math.abs(out.left!.fps - 50)).toBeLessThan(1);
    expect(Math.abs(out.center!.fps - 120)).toBeLessThan(1);

    for (let t = 5250; t <= 7500; t += 250) out = poll(t, 250, Math.floor(t * 0.12));
    expect(out.left!.fps).toBe(0);
    expect(Math.abs(out.center!.fps - 120)).toBeLessThan(1);
  });
});

describe("channelMetadata (advert → VERBATIM channel metadata)", () => {
  it("copies opaque pixelFormat / stride / significantBits verbatim", () => {
    const meta = channelMetadata({
      pixelFormat: "BayerRG12p/bz2", // opaque, codec-suffixed — never parsed
      dtype: "U16",
      width: 100,
      height: 50,
      channels: 1,
      bytesPerFrame: 7500,
      stride: 150, // advert's own number (100 * 1.5) — NOT recomputed
      significantBits: 12,
      maxBytes: 8192,
    });
    expect(meta).toEqual({
      dtype: "U16",
      shape: "[50,100]",
      width: "100",
      height: "50",
      channels: "1",
      pixelFormat: "BayerRG12p/bz2",
      significantBits: "12",
      stride: "150",
    });
  });

  it("falls back to bytesPerFrame/height for a missing stride, 0 for missing significantBits", () => {
    const meta = channelMetadata({
      pixelFormat: "Mono8",
      dtype: "U8",
      width: 8,
      height: 4,
      channels: 1,
      bytesPerFrame: 32,
    });
    expect(meta.stride).toBe("8"); // 32 / 4
    expect(meta.significantBits).toBe("0");
  });

  it("writes a 3-dim shape for multi-channel adverts", () => {
    const meta = channelMetadata({
      pixelFormat: "RGBA8",
      dtype: "U8",
      width: 4,
      height: 2,
      channels: 4,
      bytesPerFrame: 32,
    });
    expect(meta.shape).toBe("[2,4,4]");
  });
});

// ============================================================================
// The host, driven over a FAKE native seam.
// ============================================================================

const PORT = {} as ReturnType<RecorderNative["exposuresIn"]>;

type CreateOpts = Parameters<RecorderNative["create"]>[0];

/** A controllable fake `core.Recorder`: records every call; finalize is a
 *  deferred the test resolves (or leaves pending to exercise the deadline). */
function fakeNative(opts: { notices?: FrameNotice[]; stats?: Record<string, StreamCounters> } = {}) {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  let resolveFinalize: ((s: NativeFinalizeResult) => void) | null = null;
  const state = {
    calls,
    createOpts: null as CreateOpts | null,
    notices: opts.notices ?? [],
    stats: opts.stats ?? {},
    aborted: false,
    destroyed: false,
    failure: null as string | null,
    finalize: (
      s: Omit<NativeFinalizeResult, "outcome"> & Partial<Pick<NativeFinalizeResult, "outcome" | "reason">>,
    ) => resolveFinalize?.({ outcome: "ok", ...s }),
    of: (method: string) => calls.filter((c) => c.method === method),
  };
  const record =
    (method: string) =>
    (...args: unknown[]) => {
      calls.push({ method, args });
    };
  const native: RecorderNative = {
    create(o) {
      calls.push({ method: "create", args: [o] });
      state.createOpts = o;
      return 42;
    },
    addStream: record("addStream") as RecorderNative["addStream"],
    removeStream: record("removeStream") as RecorderNative["removeStream"],
    addDataStream: record("addDataStream") as RecorderNative["addDataStream"],
    removeDataStream: record("removeDataStream") as RecorderNative["removeDataStream"],
    postData: record("postData") as RecorderNative["postData"],
    exposuresIn: () => PORT,
    nameVisit: record("nameVisit") as RecorderNative["nameVisit"],
    setCalibration: record("setCalibration") as RecorderNative["setCalibration"],
    finishExposures: record("finishExposures") as RecorderNative["finishExposures"],
    takeExposureNotes: () => [],
    takeNotices() {
      const out = state.notices;
      state.notices = [];
      return out;
    },
    stats() {
      return state.stats;
    },
    finalize(_handle, ...args) {
      calls.push({ method: "finalize", args });
      return new Promise<NativeFinalizeResult>((res) => {
        resolveFinalize = res;
      });
    },
    abort() {
      state.aborted = true;
    },
    failure() {
      return state.failure;
    },
    destroy() {
      state.destroyed = true;
    },
  };
  return { native, state };
}

/** A recorded pipe over a node another owner declares. `packed` has a codec
 *  suffix, a stride and significant bits, which the recorder copies verbatim. */
function recorded(pipeId: string, packed = false): RecordedPipe {
  const geometry = packed
    ? { pixelFormat: "BayerRG12p/bz2", dtype: "U16", width: 100, height: 50, stride: 150, bytesPerFrame: 7500, significantBits: 12, maxBytes: 8192 } as const
    : { pixelFormat: "Mono8", dtype: "U8", width: 2, height: 2, stride: 2, bytesPerFrame: 4, maxBytes: 4 } as const;
  return { pipeId, spec: { id: pipeId, channels: 1, ringDepth: 4, ...geometry } };
}
/** The pipes recorders hold now. */
const held = () => graphReport().filter((row) => row.kind === "recorder").flatMap((row) => row.inputs.map(({ from }) => from)).filter((from) => from.startsWith("pipe/"));

beforeEach(() => {
  setGraph(memoryGraph());
  const pipes = ["L", "C", "R", "a", "b", "l", "center"].map((name) => `pipe/${name}`);
  applyGraph("app", { nodes: Object.assign({ "camera/1": { kind: "camera", params: { device: { serial: "1" } } } },
    ...pipes.map((id) => ({ [id]: { kind: "raw", inputs: ["camera/1"], params: {}, ...outputOf(recorded(id).spec) } }))) as Description["nodes"] });
});

describe("createRecorderNode (thin native driver)", () => {
  it("passes the schema constants + session metadata into native create", () => {
    const { native, state } = fakeNative();
    createRecorderNode({
      id: "recorder/create",
      path: "/tmp/rec-create",
      streams: {},
      timestamp: "2026-07-10T00:00:00.000Z",
      native,
    });
    const o = state.createOpts!;
    // Every recording rides out a writer stall of a second at 30 fps.
    expect(o.maxQueuedFrames).toBe(32);
    expect(o.profile).toBe("fovea");
    expect(o.library).toBe("FoveaCamApp");
    expect(o.session).toEqual({
      timestamp: "2026-07-10T00:00:00.000Z",
      app: "FoveaCamApp",
      formatVersion: "4",
      bindingRevision: "null",
      bindingReassigned: "null",
    });
    expect(o.sessionMetaName).toBe("fovea:session");
    expect(o.finalizeMetaName).toBe("fovea:finalize");
    expect(o.wideCameraMetaName).toBe("fovea:wide-camera");
    expect(o.rawFrameSchemaName).toBe("fovea.raw_frame/v1");
    expect(o.rawFrameEncoding).toBe("x-fovea-raw");
    expect(o.telemetryTopic).toBe("telemetry");
    expect(o.schemaEncoding).toBe("jsonschema");
    // One `<path>.fcap` file per recording — no per-recording directory.
    expect(o.filePath).toBe("/tmp/rec-create.fcap");
    expect(o.cameraMatrix).toBeUndefined();
  });

  it("JSON-encodes the wide cameraMatrix singleton (strings stay strings)", () => {
    const { native, state } = fakeNative();
    createRecorderNode({
      id: "recorder/cam",
      path: "/tmp/rec-cam",
      streams: {},
      timestamp: "t",
      cameraMatrix: {
        matrix: [[1000, 0, 512], [0, 1000, 384], [0, 0, 1]],
        distortion: [0.1, -0.2, 0, 0, 0.05],
        model: "pinhole",
      },
      native,
    });
    expect(state.createOpts!.cameraMatrix).toEqual({
      matrix: "[[1000,0,512],[0,1000,384],[0,0,1]]",
      distortion: "[0.1,-0.2,0,0,0.05]",
      model: "pinhole",
    });
  });

  it("taps every initial stream with VERBATIM advert metadata", () => {
    const { native, state } = fakeNative();
    createRecorderNode({
      id: "recorder/init",
      path: "/tmp/rec-init",
      streams: { left: recorded("pipe/L", true) },
      timestamp: "t",
      native,
    });
    const add = state.of("addStream");
    expect(add).toHaveLength(1);
    const [, name, pipeId, metadata] = add[0]!.args as [number, string, string, Record<string, string>];
    expect(name).toBe("left");
    expect(pipeId).toBe("pipe/L");
    expect(metadata).toMatchObject({
      pixelFormat: "BayerRG12p/bz2", // opaque, unchanged
      dtype: "U16",
      stride: "150", // verbatim
      significantBits: "12", // verbatim (NOT derived from the suffixed name)
    });
  });

  it("posts notices for every stream when onWritten listens", () => {
    const { native, state } = fakeNative();
    createRecorderNode({
      id: "recorder/gating-written",
      path: "/tmp/rec-gating-written",
      streams: { a: recorded("pipe/a"), b: recorded("pipe/b") },
      timestamp: "t",
      onWritten: () => {},
      native,
    });
    expect(state.of("addStream").every((c) => c.args[4] === true)).toBe(true);
  });

  it("releases its pipes when native create throws (build unwind)", () => {
    const { native } = fakeNative();
    native.create = () => {
      throw new Error("no disk");
    };
    expect(() =>
      createRecorderNode({
        id: "recorder/fail",
        path: "/tmp/rec-fail",
        streams: { a: recorded("pipe/a") },
        timestamp: "t",
        native,
      }),
    ).toThrow("no disk");
    expect(held()).toEqual([]);
  });

  it("creates no container when a pipe is not on the graph", () => {
    const { native, state } = fakeNative();
    expect(() =>
      createRecorderNode({
        id: "recorder/fail-hold", path: "/tmp/rec-fail-hold", timestamp: "t", native,
        streams: { a: recorded("pipe/a"), b: recorded("pipe/gone") },
      }),
    ).toThrow("pipe/gone");
    expect(held()).toEqual([]);
    expect(state.of("create")).toHaveLength(0);
  });

  it("aborts + releases when an initial tap fails (unknown pipe)", () => {
    const { native, state } = fakeNative();
    native.addStream = () => {
      throw new Error("unknown pipe");
    };
    expect(() =>
      createRecorderNode({
        id: "recorder/fail-tap",
        path: "/tmp/rec-fail-tap",
        streams: { a: recorded("pipe/a") },
        timestamp: "t",
        native,
      }),
    ).toThrow("unknown pipe");
    expect(state.aborted).toBe(true);
    expect(state.destroyed).toBe(true);
    expect(held()).toEqual([]);
  });
});

describe("createRecorderNode dynamic streams + data channels", () => {
  it("addStream holds the pipe and taps it; re-adding a live name throws", () => {
    const { native, state } = fakeNative();
    const node = createRecorderNode({
      id: "recorder/add",
      path: "/tmp/rec-add",
      streams: {},
      timestamp: "t",
      native,
    });
    node.addStream("left", recorded("pipe/L", true));
    const add = state.of("addStream");
    expect(add).toHaveLength(1);
    expect(add[0]!.args[1]).toBe("left");
    expect((add[0]!.args[3] as Record<string, string>).significantBits).toBe("12");
    expect(() => node.addStream("left", recorded("pipe/L2", true))).toThrow(RecorderFinalizedError);
  });

  it("removeStream detaches the tap and releases the pipe IMMEDIATELY (synchronous contract)", () => {
    const { native, state } = fakeNative();
    const node = createRecorderNode({
      id: "recorder/remove",
      path: "/tmp/rec-remove",
      streams: { left: recorded("pipe/L", true) },
      timestamp: "t",
      native,
    });
    node.removeStream("left");
    expect(state.of("removeStream").map((c) => c.args[1])).toEqual(["left"]);
    // The brick's tap detach is synchronous, so the pipe releases at once.
    expect(held()).toEqual([]);
    // Unknown name → no-op.
    node.removeStream("nope");
    expect(state.of("removeStream")).toHaveLength(1);
  });

  it("addStream / addDataStream after stop() throw RecorderFinalizedError", async () => {
    const { native, state } = fakeNative();
    const node = createRecorderNode({
      id: "recorder/finalized",
      path: "/tmp/rec-finalized",
      streams: {},
      timestamp: "t",
      finalizeDeadlineMs: 10,
      native,
    });
    const stopping = node.stop(); // sets finalizing synchronously
    expect(() => node.addStream("late", recorded("pipe/late", true))).toThrow(RecorderFinalizedError);
    expect(() => node.addDataStream("fovea/late")).toThrow(RecorderFinalizedError);
    state.finalize({ messageCount: 0n, chunkCount: 0, bytes: 0 });
    await stopping;
  });

  it("data channels: addDataStream/postData/removeDataStream plumb through, with guards", () => {
    const { native, state } = fakeNative();
    const node = createRecorderNode({
      id: "recorder/data",
      path: "/tmp/rec-data",
      streams: {},
      timestamp: "t",
      native,
    });
    // postData for an unadded channel is silently dropped (not posted).
    node.postData("fovea/1", { tNs: 1, bbox: { x: 0, y: 0, width: 1, height: 1 }, frames: {} });
    expect(state.of("postData")).toHaveLength(0);

    node.addDataStream("fovea/1");
    expect(state.of("addDataStream").map((c) => c.args[1])).toEqual(["motion/exposures", "fovea/1"]);

    node.postData("fovea/1", {
      tNs: 1234,
      bbox: { x: 10, y: 20, width: 30, height: 40 },
      frames: { left: 7, center: 7, right: 8 },
    });
    const data = state.of("postData");
    expect(data).toHaveLength(1);
    expect(data[0]!.args[1]).toBe("fovea/1");
    expect(JSON.parse(data[0]!.args[2] as string)).toEqual({
      tNs: 1234,
      bbox: { x: 10, y: 20, width: 30, height: 40 },
      frames: { left: 7, center: 7, right: 8 },
    });

    node.removeDataStream("fovea/1");
    expect(state.of("removeDataStream").map((c) => c.args[1])).toEqual(["fovea/1"]);
    // After removal, postData is dropped again.
    node.postData("fovea/1", { tNs: 2, bbox: { x: 0, y: 0, width: 1, height: 1 }, frames: {} });
    expect(state.of("postData")).toHaveLength(1); // unchanged
  });
});

describe("createRecorderNode stop()", () => {
  it("forwards the final frame identities after finalize", async () => {
    const { native, state } = fakeNative();
    const received: FrameNotice[] = [];
    const node = createRecorderNode({
      id: "recorder/final-notice", path: "/tmp/rec-final", timestamp: "t", native,
      streams: { left: recorded("pipe/l") },
      onWritten: n => received.push(n),
    });
    const stopping = node.stop();
    const last = { stream: "left", seq: 0, tNs: 100n, logTimeNs: 101n };
    state.notices.push(last);
    state.finalize({ messageCount: 1n, chunkCount: 1, bytes: 500 });
    await stopping;
    expect(received).toEqual([last]);
  });

  it("finalizes, maps native stats to FinalizeStats, destroys, releases pipes AFTER", async () => {
    const { native, state } = fakeNative();
    const node = createRecorderNode({
      id: "recorder/stop",
      path: "/tmp/rec-stop",
      streams: { a: recorded("pipe/a") },
      timestamp: "t",
      native,
    });
    const stopping = node.stop();
    expect(held()).toEqual(["pipe/a"]);
    state.finalize({ messageCount: 123n, chunkCount: 4, bytes: 999 });
    const stats = await stopping;
    // bigint messageCount crosses to the FinalizeStats string shape.
    expect(stats).toEqual({ messageCount: "123", chunkCount: 4, bytes: 999 });
    expect(state.destroyed).toBe(true);
    expect(held()).toEqual([]); // released only after finalize+destroy
    // stop() is idempotent.
    expect(await node.stop()).toEqual({ messageCount: "0", chunkCount: 0, bytes: 0 });
  });

  it("stop() aborts on a wedged finalize (R-2 deadline) and releases pipes", async () => {
    const { native, state } = fakeNative();
    const node = createRecorderNode({
      id: "recorder/deadline",
      path: "/tmp/rec-deadline",
      streams: { center: recorded("pipe/center") },
      timestamp: "t",
      finalizeDeadlineMs: 20, // race the never-resolving fake finalize
      native,
    });
    const stats = await node.stop();
    // Deadline path → truncated stats, native aborted, container left on disk.
    // The sentinel carries `truncated: true` so the recording service can
    // surface it instead of publishing a clean stop.
    expect(stats).toEqual({ messageCount: "0", chunkCount: 0, bytes: 0, truncated: true });
    expect(state.aborted).toBe(true);
    // The native finalize never settled, so its handle is left alone.
    expect(state.destroyed).toBe(false);
    // Ordering preserved: pipes released only AFTER the (forced) stop.
    expect(held()).toEqual([]);
  });

  it("raises a native write failure once, while recording", async () => {
    vi.useFakeTimers();
    try {
      const { native, state } = fakeNative();
      const failures: string[] = [];
      const node = createRecorderNode({
        id: "recorder/write-failure",
        path: "/tmp/rec-write-failure",
        streams: { a: recorded("pipe/a") },
        timestamp: "t",
        native,
        pollMs: 10,
        onFailed: (reason) => failures.push(reason),
      });
      vi.advanceTimersByTime(30);
      expect(failures).toEqual([]);
      state.failure = "write failed: No space left on device";
      vi.advanceTimersByTime(50);
      expect(failures).toEqual(["write failed: No space left on device"]);
      const stopping = node.stop();
      await vi.advanceTimersByTimeAsync(0);
      state.finalize({
        outcome: "failed",
        reason: "write failed: No space left on device",
        messageCount: 3n,
        chunkCount: 1,
        bytes: 10,
      });
      expect(await stopping).toEqual({
        messageCount: "3",
        chunkCount: 1,
        bytes: 10,
        truncated: true,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the camera tap held until an outstanding readout is written", async () => {
    vi.useFakeTimers();
    try {
      const { native, state } = fakeNative();
      const written: FrameNotice[] = [];
      const node = createRecorderNode({
        id: "recorder/readout", path: "/tmp/rec-readout",
        streams: { right: recorded("pipe/R") }, timestamp: "t", native,
        onWritten: notice => written.push(notice),
        awaitingReadout: () => written.length === 0,
      });
      const stopping = node.stop();
      await vi.advanceTimersByTimeAsync(3);
      expect(state.of("finalize")).toHaveLength(0);
      state.notices.push({ stream: "right", seq: 7, logTimeNs: 21_000_000n, tNs: 14_000_000n });
      await vi.advanceTimersByTimeAsync(1);
      expect(written.map(n => n.seq)).toEqual([7]);
      expect(state.of("finalize")).toHaveLength(1);
      state.finalize({ messageCount: 1n, chunkCount: 1, bytes: 50 });
      await stopping;
    } finally {
      vi.useRealTimers();
    }
  });

  it("re-folds stats AFTER finalize so the drain's tail frames are counted", async () => {
    // The drain writes frames AFTER the pre-finalize poll; the host must fold
    // once more post-finalize or `stats()` undercounts.
    const stats: Record<string, StreamCounters> = {
      a: { ingested: 5, dropped: 0, droppedQueue: 0, droppedRing: 0, droppedUpstream: 0, written: 5, bytes: 500 },
    };
    const { native, state } = fakeNative({ stats });
    const node = createRecorderNode({
      id: "recorder/tailfold",
      path: "/tmp/rec-tailfold",
      streams: { a: recorded("pipe/a") },
      timestamp: "t",
      native,
    });
    const stopping = node.stop(); // pre-finalize poll sees written=5
    // The drain writes 3 more frames before the writer closes the container.
    stats.a = { ingested: 8, dropped: 0, droppedQueue: 0, droppedRing: 0, droppedUpstream: 0, written: 8, bytes: 800 };
    state.finalize({ messageCount: 8n, chunkCount: 8, bytes: 800 });
    await stopping;
    expect(node.stats().a).toMatchObject({ frames: 8, bytes: 800 });
  });

  it("folds native stats into the UI shape on the stop() drain", async () => {
    const { native, state } = fakeNative({
      stats: {
        a: { ingested: 10, dropped: 2, droppedQueue: 2, droppedRing: 0, droppedUpstream: 0, written: 8, bytes: 800 },
      },
    });
    const node = createRecorderNode({
      id: "recorder/uistats",
      path: "/tmp/rec-uistats",
      streams: { a: recorded("pipe/a") },
      timestamp: "t",
      native,
    });
    const stopping = node.stop();
    state.finalize({ messageCount: 8n, chunkCount: 8, bytes: 800 });
    await stopping;
    expect(node.stats().a).toMatchObject({
      frames: 8,
      dropped: 2,
      droppedQueue: 2,
      droppedRing: 0,
      bytes: 800,
    });
  });
});

describe("createRecorderNode exposure records", () => {
  function source() {
    const known: Calibration[] = [];
    const listeners = new Set<(c: Calibration) => void>();
    return {
      linked: [] as unknown[],
      exposureRecordsDropped: 3,
      linkRecords: vi.fn(function (this: { linked: unknown[] }, port: unknown) {
        this.linked.push(port);
        return () => void this.linked.splice(this.linked.indexOf(port), 1);
      }),
      onCalibration(cb: (c: Calibration) => void) {
        known.forEach(cb);
        listeners.add(cb);
        return () => void listeners.delete(cb);
      },
      apply(c: Calibration) {
        known.push(c);
        listeners.forEach(cb => cb(c));
      },
    };
  }

  it("joins the controller's records with each eye's frames natively until it stops", async () => {
    const { native, state } = fakeNative();
    const exposures = source();
    const node = createRecorderNode({
      id: "recorder/exposures", path: "/tmp/rec-exposures",
      streams: { "left-raw": recorded("pipe/L"), center: recorded("pipe/C") },
      timestamp: "t", native,
      exposures: { source: exposures, visits: new Map([[4, "A"]]) },
    });
    expect(state.createOpts!.exposures).toEqual({
      topic: EXPOSURE_TOPIC, calibrationTopic: CALIBRATION_TOPIC, L: "left-raw", namedVisits: true });
    expect(state.of("addDataStream").map(c => c.args[1])).toContain(EXPOSURE_TOPIC);
    expect(exposures.linked).toEqual([PORT]);
    node.nameVisit(5, "B");
    expect(state.of("nameVisit").map(c => c.args.slice(1))).toEqual([[4, "A"], [5, "B"]]);
    exposures.exposureRecordsDropped += 2;
    const stopping = node.stop();
    state.finalize({ messageCount: 1n, chunkCount: 1, bytes: 50 });
    await stopping;
    expect(state.of("finalize")[0]!.args[1]).toBe(2);
    expect(exposures.linked).toEqual([]);
    const order = state.calls.map(c => c.method);
    expect(order.indexOf("finishExposures")).toBeLessThan(order.indexOf("finalize"));
  });

  const TERMS10 = ["x^{3}", "x^{2} * y", "x * y^{2}", "y^{3}", "x^{2}", "x * y", "y^{2}", "x", "y", ""];
  const cubic = (s: number) => ({
    expansions: TERMS10,
    parameters: { x: TERMS10.map((_, i) => (i === 7 ? s : 0)), y: TERMS10.map((_, i) => (i === 8 ? s : 0)) },
    predict: (p: { x: number; y: number }) => ({ x: p.x * s, y: p.y * s }),
  });
  const a2h = { expansions: ["x", ""], parameters: Object.fromEntries(Array.from({ length: 9 }, (_, i) => [String(i), [0, i]])) };
  const calibrated = motionCalibration({
    id: "cal-1",
    steering: { L: { A2V: cubic(100), V2A: cubic(0.01) }, R: { A2V: cubic(50), V2A: cubic(0.02) } },
    drift: { L: { x: 0.5, y: -0.5 } },
    baselineMm: 120,
    homographies: { L: a2h, R: a2h },
  });

  function recorder() {
    const { native, state } = fakeNative();
    const exposures = source();
    const node = createRecorderNode({
      id: "recorder/calibrations", path: "/tmp/rec-calibrations",
      streams: { "left-raw": recorded("pipe/L") },
      timestamp: "t", native,
      exposures: { source: exposures },
    });
    const posted = () => state.of("postData").map(c => ({ topic: c.args[1], doc: JSON.parse(c.args[2] as string) }));
    return { node, state, exposures, posted };
  }

  it("gives the brick the document of every calibration, none for raw volts", () => {
    const { state, exposures } = recorder();
    exposures.apply(identityCalibration());
    exposures.apply(calibrated);
    const [identity, cal1, ...rest] = state.of("setCalibration").map(c => c.args.slice(1) as [string, string]);
    expect(rest).toEqual([]);
    expect(identity).toEqual(["identity", ""]);
    expect(cal1![0]).toBe("cal-1");
    expect(JSON.parse(cal1![1])).toEqual({
      id: "cal-1",
      left: { v2a: { x: cubic(0.01).parameters.x, y: cubic(0.01).parameters.y }, drift: { x: 0.5, y: -0.5 }, a2h },
      right: { v2a: { x: cubic(0.02).parameters.x, y: cubic(0.02).parameters.y }, drift: { x: 0, y: 0 }, a2h },
    });
  });

  it("writes roster snapshots until the container finalizes", async () => {
    const { node, state, posted } = recorder();
    node.postRoster({ targets: [{ id: "t1", label: "A" }] });
    node.postRoster({ targets: [{ id: "t1", label: "A", enabled: false }, { id: "t2", eyes: "L" }] });
    const stopping = node.stop();
    node.postRoster({ targets: [] });
    state.finalize({ messageCount: 1n, chunkCount: 1, bytes: 50 });
    await stopping;
    expect(state.of("addDataStream").map(c => c.args[1])).toEqual([EXPOSURE_TOPIC, TARGETS_TOPIC]);
    expect(posted().filter(d => d.topic === TARGETS_TOPIC).map(d => d.doc.targets.length)).toEqual([1, 2]);
  });

  it("writes the settings in order once the first frame is in, or at the end without one", async () => {
    vi.useFakeTimers();
    try {
      const change = (rev: number) => ({ rev, by: "operator", atSteadyNs: String(rev), set: { zoom: rev } });
      for (const frames of [true, false]) {
        const { native, state } = fakeNative({ stats: { left: { ingested: 0, dropped: 0, droppedQueue: 0, droppedRing: 0, droppedUpstream: 0, written: 0, bytes: 0 } } });
        const node = createRecorderNode({ id: "recorder/settings", path: "/tmp/rec-settings", streams: {}, timestamp: "t", native, pollMs: 50 });
        const written = () => state.of("postData").filter(({ args }) => args[1] === "settings").map(({ args }) => JSON.parse(args[2] as string).rev);
        node.postSettings(change(1));
        node.postSettings(change(2));
        vi.advanceTimersByTime(50);
        expect(written()).toEqual([]);
        if (frames) {
          state.stats.left!.ingested = 1;
          vi.advanceTimersByTime(50);
          expect(written()).toEqual([1, 2]);
          node.postSettings(change(3));
          expect(written()).toEqual([1, 2, 3]);
        }
        const stopping = node.stop();
        node.postSettings(change(4));
        await vi.advanceTimersByTimeAsync(0);
        state.finalize({ messageCount: 1n, chunkCount: 1, bytes: 50 });
        await stopping;
        expect(written()).toEqual(frames ? [1, 2, 3] : [1, 2]);
        expect(state.of("addDataStream").filter(({ args }) => args[1] === "settings")).toHaveLength(1);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("writes accessories' answers and notes to one channel until the container finalizes", async () => {
    const { node, state, posted } = recorder();
    node.postAccessories({ kind: "peers", requestedAt: 1, requestedAtSteadyNs: "2", peers: { strip: { answer: { seed: 7 } } } });
    node.postAccessories({ kind: "note", note: "pattern 7", at: 3, atSteadyNs: "4" });
    const stopping = node.stop();
    node.postAccessories({ kind: "note", note: "late", at: 5, atSteadyNs: "6" });
    state.finalize({ messageCount: 1n, chunkCount: 1, bytes: 50 });
    await stopping;
    expect(state.of("addDataStream").map(c => c.args[1])).toEqual([EXPOSURE_TOPIC, "accessories"]);
    expect(posted().filter(d => d.topic === "accessories").map(d => d.doc.kind)).toEqual(["peers", "note"]);
  });

  it("finds each eye's stream by name", () => {
    expect(exposureStreams(["center", "right-fovea/raw", "left", "left-2"])).toEqual({ L: "left", R: "right-fovea/raw" });
    expect(exposureStreams(["center"])).toEqual({});
  });
});
