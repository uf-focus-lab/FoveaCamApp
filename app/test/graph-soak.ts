// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Every node kind over the real engine and a fake camera: frames reach the last
// pipe of each chain, discovery follows, and nothing is left behind.
//   ../node_modules/.bin/vitest run -c vitest.soak.config.ts test/graph-soak.ts

import { expect, it, vi } from "vitest";
import { Aravis, Graph, Pipe, Testing, cleanup } from "core";
import type { Camera } from "core/Aravis";
import { nodeId } from "@lib/orchestrator/graph-contract";
import { applyGraph, graphReport, setGraph, type Description } from "@orchestrator/graph";
import { createCaptureNode } from "@orchestrator/capture-node";
import { createCaptureHelper, rawSingleShot } from "@orchestrator/capture-helper";
import { asBroker, pipeSession } from "@orchestrator/pipe-session";
import {
  SIGNED_DISPARITY_HEATMAP_RANGE, SIGNED_DISPARITY_WINDOW, cameraNodes, cameraPipeSpec, compositeNode, cropNode,
  heatmapNode, outputOf, recordedNodes, scaleNode, sizeOf, stereoNode, undistortNode,
} from "@orchestrator/graph-nodes";
import { createRawRecording } from "@orchestrator/raw-recording";
import { COMPOSITE, manualControlGraph } from "@modules/manual-control/graph";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCaptureWorker } from "./capture-worker-build";
import { fakeConnectors } from "./helpers/fake-connectors";

const CYCLES = Number(process.env.SOAK_CYCLES ?? 25);

/** One node of every kind that takes frames, over one camera. */
function everyKind(camera: Camera): NonNullable<Description["nodes"]> {
  const size = sizeOf(camera), convert = nodeId.convert(camera.serial), flat = nodeId.undistort(camera.serial);
  const picture = outputOf(cameraPipeSpec(camera));
  return {
    ...cameraNodes(camera),
    ...recordedNodes({ camera }, () => true).nodes,
    [flat]: undistortNode(camera, { homography: true }),
    "soak/stereo": stereoNode(flat, flat, size, SIGNED_DISPARITY_WINDOW),
    "soak/heatmap": heatmapNode("soak/stereo", size, SIGNED_DISPARITY_HEATMAP_RANGE),
    "soak/composite": compositeNode(flat, flat, size, { mode: "difference" }),
    "soak/crop": cropNode(flat, size, { x: 0, y: 0, width: 64, height: 64 }),
    "soak/scale": scaleNode(flat, size, { ratio: 0.5 }),
    "soak/alternating": { kind: "alternating", inputs: [convert], params: { periodNs: 1_000_000n }, ...picture },
    "soak/stack": { kind: "raster-stack", inputs: [convert], params: { intervalsNs: [1_000_000n], pulseWidthsUs: [10] }, ...picture },
  };
}

it(`builds and retires every node kind ${CYCLES} times`, async () => {
  Testing.enableFakeCamera();
  const camera = (await Aravis.Camera.list())[0]! as Camera;
  const { session, sync } = pipeSession({ broker: asBroker(Pipe) });
  const setState = vi.spyOn(session, "setState");
  const discovered = () => Object.keys(setState.mock.lastCall![1] as object).sort();
  setGraph(Graph, sync);
  const nodes = everyKind(camera);
  // The two sorters wait for pulses the fake camera has none of.
  const fed = Object.keys(nodes).filter((id) => id !== nodeId.camera(camera.serial) && !/alternating|stack/.test(id));

  for (let cycle = 0; cycle < CYCLES; cycle++) {
    applyGraph("soak", { nodes, holds: cycle ? [] : fed.map((pipe) => ({ pipe, maxHz: Infinity })) });
    if (cycle === 0) {
      expect(discovered()).toEqual(Pipe.list().map(({ id }) => id).sort());
      await vi.waitFor(() => expect(fed.filter((id) => !produced(id))).toEqual([]), 5000);
    }
    applyGraph("soak", {});
    expect(graphReport()).toEqual([]);
    expect(Pipe.list()).toEqual([]);
  }
  expect(discovered()).toEqual([]);
  camera.release();
});

const produced = (id: string) => graphReport().find((row) => row.id === id)?.pipe?.bytesTotal ?? 0;

it("runs Manual Control's graph, a zlib recording and a shot over one camera", async () => {
  const camera = (await Aravis.Camera.list())[0]! as Camera;
  setGraph(Graph);
  const lease = { camera };
  const triple = { leases: { L: lease, C: lease, R: lease }, undistort: null } as never;
  const convert = `camera/${camera.serial}/convert`;
  const graph = manualControlGraph(triple, { mode: "anaglyph", style: "RC" }, 60);
  applyGraph("manual-control", graph);
  Pipe.connect(COMPOSITE);
  await vi.waitFor(() => expect(produced(COMPOSITE)).toBeGreaterThan(0), 5000);
  const epochs = () => graphReport().map(({ id, epoch }) => [id, epoch]);
  const before = epochs();
  applyGraph("manual-control", manualControlGraph(triple, { mode: "difference", style: "RB" }, 60));
  expect(epochs()).toEqual(before);

  const dir = mkdtempSync(join(tmpdir(), "fovea-graph-"));
  let stats: Record<string, { frames: number }> = {};
  const recording = createRawRecording({
    id: "recorder/soak", connectors: () => fakeConnectors().connectors, streams: () => ({ center: camera }),
    finished: () => {}, readMethod: async () => "zlib",
    telemetry: ({ recordingStreams }) => void (recordingStreams && Object.keys(recordingStreams).length && (stats = recordingStreams)),
  });
  expect(await recording.start(join(dir, "clip"))).toBe(true);
  await vi.waitFor(() => expect(stats.center?.frames).toBeGreaterThan(3), 10_000);
  expect(await recording.stop()).toBe(true);

  let meta: object = {};
  const workerFile = await buildCaptureWorker();
  const capture = createCaptureHelper({
    id: "capture/soak", connectors: () => fakeConnectors().connectors, graphInputs: {}, camera: () => camera,
    snapshot: (reset, indexed) => rawSingleShot({ reset, indexed, stackCount: 3 }), recordingActive: () => false,
    telemetry: ({ capture_meta }) => void (capture_meta && (meta = capture_meta)),
    createNode: (options) => createCaptureNode({ ...options, workerFile }),
  });
  capture.build();
  await capture.captureShot();
  expect(Object.keys(meta)).toContain("sensor");
  await capture.stop();

  expect(produced(convert)).toBeGreaterThan(0);
  Pipe.disconnect(COMPOSITE);
  applyGraph("manual-control", {});
  expect(graphReport().filter(({ epoch }) => epoch)).toEqual([]);
  rmSync(dir, { recursive: true });
  camera.release();
  cleanup();
}, 60_000);
