// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Unit tests for the shared CAPTURE helper: the command round-trip + telemetry,
// the recording-vs-capture exclusivity
// refusal, the "not ready" degradation, the burst-timeout rejection pass-through
// (captureBusy always resets), and the extracted ON-DEMAND acquire sequence with
// its reverse-order error unwind. A FAKE capture node (via the `createNode` seam)
// stands in for the worker.

import { beforeEach, describe, it, expect, vi } from "vitest";
import { applyGraph, graphReport, setGraph } from "@orchestrator/graph";
import { memoryGraph } from "./helpers/memory-graph";
import { cameraNodes } from "@orchestrator/graph-nodes";
import {
  createCaptureHelper,
  rawSingleShot,
  type CaptureHelperDeps,
} from "@orchestrator/capture-helper";
import type {
  CaptureNodeHandle,
  CaptureNodeOptions,
  CapturePlan,
  CaptureShot,
  AcquireStreams,
} from "@orchestrator/capture-node";
import type { Serializable } from "@lib/orchestrator/protocol";
import { fakeConnectors } from "./helpers/fake-connectors";

// --- fakes ------------------------------------------------------------------

function fakeSnapshot(reset: boolean, indexed: boolean): CaptureShot {
  return {
    reset,
    indexed,
    stackCount: 3,
    H_L: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    H_R: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    rect: { x: 0, y: 0, width: 10, height: 10 },
    meta: { fovea: {}, left: {}, right: {} },
  };
}

const CAMERAS = {
  left: { serial: "L1", pixel_format: "Mono8", getFeatureInt: () => 4 },
  right: { serial: "R1", pixel_format: "Mono8", getFeatureInt: () => 4 },
};

/** A fake capture node whose `capture` resolves a manifest (or rejects, to
 *  simulate the F1 burst timeout). Records the acquireStreams the helper wired
 *  so a test can drive the extracted on-demand connect/release logic. */
function fakeNode(opts: {
  capture?: (plan: CapturePlan) => Promise<Record<string, Serializable>>;
}) {
  const shots: CapturePlan[] = [];
  let acquireStreams: AcquireStreams | null = null;
  let manifest: Record<string, Serializable> = {};
  const handle: CaptureNodeHandle = {
    id: "capture/test",
    capture: vi.fn(async (shot: CapturePlan) => {
      shots.push(shot);
      manifest = opts.capture
        ? await opts.capture(shot)
        : ({ fovea: {}, left: {}, right: {} } as Record<string, Serializable>);
      return manifest;
    }),
    getPreview: vi.fn(async () => null),
    stagePreview: vi.fn(async () => ({})),
    publishPending: vi.fn(async () => manifest),
    save: vi.fn(async () => {}),
    discard: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
  };
  const createNode = (options: CaptureNodeOptions): CaptureNodeHandle => {
    acquireStreams = options.acquireStreams;
    return handle;
  };
  return {
    handle,
    shots,
    createNode,
    get acquireStreams() {
      return acquireStreams;
    },
  };
}

function makeHelper(over: Partial<CaptureHelperDeps> = {}) {
  const telemetry = vi.fn();
  const node = fakeNode({});
  let recording = false;
  const deps: CaptureHelperDeps = {
    connectors: () => fakeConnectors().connectors, id: "capture/test",
    graphInputs: { center: "camera/C1/convert" },
    cameras: () => CAMERAS,
    snapshot: (reset, indexed) => fakeSnapshot(reset, indexed),
    recordingActive: () => recording,
    telemetry,
    createNode: node.createNode,
    ...over,
  };
  const helper = createCaptureHelper(deps);
  return {
    helper,
    telemetry,
    node,
    setRecording: (v: boolean) => (recording = v),
  };
}

/** A SINGLE-STREAM helper: the `camera` dep switches the
 *  helper to the degenerate single-stream mode. `snapshot` builds a
 *  `rawSingleShot` (or null when no camera is selected). */
function makeSingleHelper(over: Partial<CaptureHelperDeps> = {}) {
  const telemetry = vi.fn();
  const node = fakeNode({});
  let recording = false;
  let camera: (typeof CAMERAS.left) | null = CAMERAS.left;
  const deps: CaptureHelperDeps = {
    connectors: () => fakeConnectors().connectors, id: "capture/test",
    graphInputs: {},
    camera: () => camera,
    snapshot: (reset, indexed) =>
      camera ? rawSingleShot({ reset, indexed, stackCount: 3, resource: "sensor" }) : null,
    recordingActive: () => recording,
    telemetry,
    createNode: node.createNode,
    ...over,
  };
  const helper = createCaptureHelper(deps);
  return {
    helper,
    telemetry,
    node,
    setRecording: (v: boolean) => (recording = v),
    setCamera: (c: (typeof CAMERAS.left) | null) => (camera = c),
  };
}

// --- tests ------------------------------------------------------------------

describe("captureShot", () => {
  it("builds the snapshot, forwards to the node, and toggles captureBusy + capture_meta", async () => {
    const { helper, telemetry, node } = makeHelper();
    helper.build();
    await helper.captureShot(); // fresh (unindexed)
    expect(node.shots).toHaveLength(1);
    expect(node.shots[0]).toMatchObject({ reset: true, indexed: false });
    expect(helper.capturing).toBe(false); // settled
    // captureBusy true then false; capture_meta published with the manifest.
    expect(telemetry).toHaveBeenCalledWith({ captureBusy: true });
    expect(telemetry).toHaveBeenCalledWith({ captureBusy: false });
    expect(telemetry).toHaveBeenCalledWith({
      capture_meta: { fovea: {}, left: {}, right: {} },
    });
  });

  it("treats a present tag as an indexed (raster) accumulation", async () => {
    const { helper, node } = makeHelper();
    helper.build();
    await helper.captureShot(2);
    expect(node.shots[0]).toMatchObject({ reset: false, indexed: true });
    // tag === 0 starts a FRESH accumulation but is still indexed (raster) — the
    // first raster shot (matches manual-control's original semantics).
    await helper.captureShot(0);
    expect(node.shots[1]).toMatchObject({ reset: true, indexed: true });
    // absent tag → a fresh UN-indexed (single-shot) capture.
    await helper.captureShot();
    expect(node.shots[2]).toMatchObject({ reset: true, indexed: false });
  });

  it.each([undefined, 0, 2])("acquires raw shot tag %s during a previous save", async tag => {
    const { helper, node } = makeHelper();
    helper.build();
    await helper.captureShot(0);
    let finishSave!: () => void;
    vi.mocked(node.handle.save).mockImplementationOnce(() =>
      new Promise<void>(resolve => { finishSave = resolve; }));
    const saving = helper.save("/old", "png");
    try {
      await vi.waitFor(() => expect(finishSave).toBeTypeOf("function"));
      const shot = helper.captureShot(tag);
      await vi.waitFor(() => expect(node.shots).toHaveLength(2));
      expect(node.handle.capture).toHaveBeenLastCalledWith(expect.objectContaining({
        reset: tag === undefined || tag === 0, indexed: tag !== undefined,
      }), true);
      expect(node.handle.publishPending).toHaveBeenCalledOnce();
      finishSave();
      await saving;
      await shot;
      expect(node.handle.publishPending).toHaveBeenCalledTimes(2);
    } finally {
      finishSave?.();
      await helper.stop();
    }
  });

  it("refuses while a recording is active (exclusivity) — never touches the node", async () => {
    const { helper, node, setRecording } = makeHelper();
    helper.build();
    setRecording(true);
    await expect(helper.captureShot()).rejects.toThrow(/recording is active/);
    expect(node.handle.capture).not.toHaveBeenCalled();
    expect(helper.capturing).toBe(false);
  });

  it("rejects Capture not ready when the snapshot degrades to null (no undistort)", async () => {
    const { helper, node } = makeHelper({ snapshot: () => null });
    helper.build();
    await expect(helper.captureShot()).rejects.toThrow(/not ready/i);
    expect(node.handle.capture).not.toHaveBeenCalled();
  });

  it("rejects before build (no node yet)", async () => {
    const { helper } = makeHelper();
    await expect(helper.captureShot()).rejects.toThrow(/not ready/i);
  });

  it("passes a burst-timeout rejection through and still clears captureBusy", async () => {
    const err = new Error("capture burst timed out after 10000ms: left delivered 0/3");
    const node = fakeNode({ capture: () => Promise.reject(err) });
    const { helper, telemetry } = makeHelper({ createNode: node.createNode });
    helper.build();
    await expect(helper.captureShot()).rejects.toThrow(/timed out/);
    expect(helper.capturing).toBe(false);
    expect(telemetry).toHaveBeenLastCalledWith({ captureBusy: false });
  });
});

describe("getPreview / save / discard", () => {
  it("forwards getPreview to the node; null before build", async () => {
    const { helper, node } = makeHelper();
    expect(await helper.getPreview("left")).toBeNull(); // not built
    helper.build();
    await helper.getPreview("left", 1);
    expect(node.handle.getPreview).toHaveBeenCalledWith("left", 1);
  });

  it("save/discard forward to the node and clear capture_meta", async () => {
    const { helper, telemetry, node } = makeHelper();
    helper.build();
    await helper.save("/tmp/x", "png");
    expect(node.handle.save).toHaveBeenCalledWith("/tmp/x", "png");
    expect(telemetry).toHaveBeenLastCalledWith({ capture_meta: {} });
    await helper.discard();
    expect(node.handle.discard).toHaveBeenCalled();
    expect(telemetry).toHaveBeenLastCalledWith({ capture_meta: {} });
  });
});

/** The streams a helper takes for one shot, over the in-memory graph. */
function shotStreams(over: Partial<CaptureHelperDeps>) {
  const node = fakeNode({});
  makeHelper({ createNode: node.createNode, ...over }).helper.build();
  return node.acquireStreams!;
}
const running = () => graphReport().filter(({ state }) => state === "running").map(({ id }) => id);

describe("the streams of a shot", () => {
  beforeEach(() => {
    setGraph(memoryGraph());
    applyGraph("app", { nodes: cameraNodes({ serial: "C1", getFeatureInt: () => 4 }) });
  });

  it("holds the raw L/R nodes and the center for one shot, then drops them all", () => {
    const idle = graphReport();
    const shot = shotStreams({})();
    expect(running()).toEqual(["camera/C1/convert", "camera/L1/raw", "camera/R1/raw"]);
    expect(shot.streams.center).toEqual({ shmName: expect.stringContaining("camera/C1/convert"), maxBytes: 64, channels: 4 });
    expect(shot.streams.left).toMatchObject({ shmName: expect.stringContaining("camera/L1/raw"), maxBytes: 16, pixelFormat: "Mono8" });
    shot.release();
    expect(graphReport()).toEqual(idle);
  });

  it("leaves nothing behind when the center is gone", () => {
    const idle = graphReport();
    expect(shotStreams({ graphInputs: { center: "camera/gone/convert" } })).toThrow(/camera\/gone\/convert is read but is no node/);
    expect(graphReport()).toEqual(idle);
  });

  it("holds exactly the one raw stream of a single-camera shot", () => {
    const idle = graphReport();
    const shot = shotStreams({ camera: () => CAMERAS.left, graphInputs: {} })();
    expect(Object.keys(shot.streams)).toEqual(["single"]);
    expect(running()).toEqual(["camera/L1/raw"]);
    shot.release();
    expect(graphReport()).toEqual(idle);
  });
});

describe("single-stream capture", () => {
  it("rawSingleShot: one full-depth resource, `wide` only on the reset shot", () => {
    const s0 = rawSingleShot({ reset: true, indexed: false, stackCount: 5, resource: "sensor" });
    expect(s0).toMatchObject({ reset: true, indexed: false, stackCount: 5, resource: "sensor" });
    expect(s0.meta.wide).toBeDefined();
    expect(s0.meta.single).toMatchObject({ capture: "raw-stack", wrap: "none" });
    // A non-reset (raster continuation) shot carries no `wide`; default resource.
    const s1 = rawSingleShot({ reset: false, indexed: true, stackCount: 5 });
    expect(s1.meta.wide).toBeUndefined();
    expect(s1.resource).toBe("sensor");
  });

  it("forwards a single-stream shot and toggles captureBusy + capture_meta", async () => {
    const { helper, telemetry, node } = makeSingleHelper();
    helper.build();
    await helper.captureShot(); // fresh (unindexed)
    expect(node.shots).toHaveLength(1);
    expect(node.shots[0]).toMatchObject({ reset: true, indexed: false, stacks: [{ stream: "single", resource: "sensor" }] });
    const plan = node.shots[0];
    expect(plan.stacks[0].meta).toBeDefined();
    expect(plan.stacks[0].H).toBeUndefined();
    expect(plan.center).toBeUndefined();
    expect(helper.capturing).toBe(false);
    expect(telemetry).toHaveBeenCalledWith({ captureBusy: true });
    expect(telemetry).toHaveBeenCalledWith({ captureBusy: false });
    // capture_meta published from the node's manifest (stack held server-side).
    expect(telemetry).toHaveBeenCalledWith(
      expect.objectContaining({ capture_meta: expect.anything() }),
    );
  });

  it("refuses when no camera is selected — acquire throws, captureShot rejects, node untouched", async () => {
    const nodeRef = fakeNode({});
    const helper = createCaptureHelper({
      connectors: () => fakeConnectors().connectors, id: "capture/test",
      graphInputs: {},
      camera: () => null, // nothing selected
      snapshot: () => null, // → "Capture not ready"
      recordingActive: () => false,
      telemetry: vi.fn(),
      createNode: nodeRef.createNode,
    });
    helper.build();
    // The wired on-demand acquire refuses cleanly.
    expect(() => nodeRef.acquireStreams!()).toThrow(/no camera selected/);
    // The command rejects before it would post any run to the node.
    await expect(helper.captureShot()).rejects.toThrow(/not ready/i);
    expect(nodeRef.handle.capture).not.toHaveBeenCalled();
  });

  it("passes a single-stream burst-timeout rejection through and still clears captureBusy", async () => {
    const err = new Error("capture burst timed out after 10000ms: single delivered 0/3");
    const node = fakeNode({ capture: () => Promise.reject(err) });
    const { helper, telemetry } = makeSingleHelper({ createNode: node.createNode });
    helper.build();
    await expect(helper.captureShot()).rejects.toThrow(/timed out/);
    expect(helper.capturing).toBe(false);
    expect(telemetry).toHaveBeenLastCalledWith({ captureBusy: false });
  });

  it("refuses a single-stream capture while a recording is active (exclusivity)", async () => {
    const { helper, node, setRecording } = makeSingleHelper();
    helper.build();
    setRecording(true);
    await expect(helper.captureShot()).rejects.toThrow(/recording is active/);
    expect(node.handle.capture).not.toHaveBeenCalled();
    expect(helper.capturing).toBe(false);
  });
});
