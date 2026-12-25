// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Every `*-pipe.ts` wrapper over the real engine and a fake camera: frames reach
// the last pipe of each chain, discovery follows, and nothing is left behind.
//   ../node_modules/.bin/vitest run -c vitest.soak.config.ts test/graph-seams-soak.ts

import { expect, it, vi } from "vitest";
import { Aravis, Graph, Pipe, Testing, cleanup } from "core";
import type { Camera } from "core/Aravis";
import { createAlternatingPipe } from "@orchestrator/alternating-pipe";
import { createCompositePipe } from "@orchestrator/composite-pipe";
import { createCompressPipe } from "@orchestrator/compress-pipe";
import { applyGraph, graphReport, setGraph } from "@orchestrator/graph";
import { createCaptureNode } from "@orchestrator/capture-node";
import { createCaptureHelper, rawSingleShot } from "@orchestrator/capture-helper";
import { graphSeams } from "@orchestrator/graph-seams";
import { createHeatmapPipe } from "@orchestrator/heatmap-pipe";
import { asBroker, pipeSession } from "@orchestrator/pipe-session";
import { createRasterStackPipe } from "@orchestrator/raster-stack-pipe";
import { createRawPipeRegistry, rawPipeSpec } from "@orchestrator/raw-pipe";
import { cameraPipeSpec } from "@orchestrator/graph-nodes";
import { advertiseCameraPipe, retireCameraPipe } from "@orchestrator/registry";
import { createRawRecording } from "@orchestrator/raw-recording";
import { createScalePipe } from "@orchestrator/scale-pipe";
import { createSlicePipe } from "@orchestrator/slice-pipe";
import { createStereoPipe } from "@orchestrator/stereo-pipe";
import { advertiseHomographyUndistortPipe, retireUndistortPipe } from "@orchestrator/undistort-pipe";
import { COMPOSITE, manualControlGraph } from "@modules/manual-control/graph";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCaptureWorker } from "./capture-worker-build";
import { fakeConnectors } from "./helpers/fake-connectors";

const CYCLES = Number(process.env.SOAK_CYCLES ?? 25);

it(`builds and retires every wrapper ${CYCLES} times`, async () => {
  Testing.enableFakeCamera();
  const camera = (await Aravis.Camera.list())[0]! as Camera;
  const { session, sync } = pipeSession({ broker: asBroker(Pipe) });
  const setState = vi.spyOn(session, "setState");
  const discovered = () => Object.keys(setState.mock.lastCall![1] as object).sort();
  setGraph(Graph, sync);
  const seams = graphSeams();
  const rawPipes = createRawPipeRegistry(seams.raw);
  const { width, height } = cameraPipeSpec(camera);
  const size = { maxWidth: width, maxHeight: height };

  for (let cycle = 0; cycle < CYCLES; cycle++) {
    const convert = advertiseCameraPipe(seams.registry, camera);
    const undistort = advertiseHomographyUndistortPipe(seams.undistort, camera);
    const spec = rawPipeSpec(camera);
    const raw = rawPipes.acquire({ kind: "raw", camera, pipeId: spec.id, spec });
    const stereo = createStereoPipe(seams.stereo, undistort, undistort, "stereo/soak", { ...size, params: { minDisparity: -8, numDisparities: 16 } });
    const bricks = [
      stereo,
      createSlicePipe(seams.slice, undistort, `${undistort}/slice/soak`, { rect: { x: 0, y: 0, width: 64, height: 64 }, ...size }),
      createScalePipe(seams.scale, undistort, `${undistort}/scale/soak`, { ...size, params: { ratio: 0.5 } }),
      createCompositePipe(seams.composite, undistort, undistort, "stereo/soak-composite", { ...size, params: { mode: "difference" } }),
      createHeatmapPipe(seams.heatmap, stereo.pipeId, "stereo/soak/heatmap/view", { ...size, params: { min: -8, max: 8 } }),
      createCompressPipe(seams.compress, raw.spec),
      createAlternatingPipe(seams.alternating, convert, cameraPipeSpec(camera), "camera/soak/alternating", 1_000_000n),
      createRasterStackPipe(seams.rasterStack, convert, cameraPipeSpec(camera), "camera/soak/stack", { intervalsNs: [1_000_000n], pulseWidthsUs: [10] }),
    ];
    if (cycle === 0) {
      expect(discovered()).toEqual(Pipe.list().map(({ id }) => id).sort());
      const fed = bricks.slice(0, 6).map(({ pipeId }) => pipeId);
      for (const id of fed) Pipe.connect(id);
      const deadline = Date.now() + 5000;
      const quiet = () => fed.filter((id) => !graphReport().find((row) => row.id === id)!.pipe!.bytesTotal);
      while (quiet().length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
      expect(quiet()).toEqual([]);
    }
    for (const brick of bricks.reverse()) brick.retire();
    raw.release();
    retireUndistortPipe(seams.undistort, undistort);
    retireCameraPipe(seams.registry, convert);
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
  const graph = manualControlGraph(triple, { mode: "anaglyph", style: "RC" });
  applyGraph("manual-control", graph);
  Pipe.connect(COMPOSITE);
  await vi.waitFor(() => expect(produced(COMPOSITE)).toBeGreaterThan(0), 5000);
  const epochs = () => graphReport().map(({ id, epoch }) => [id, epoch]);
  const before = epochs();
  applyGraph("manual-control", manualControlGraph(triple, { mode: "difference", style: "RB" }));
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
