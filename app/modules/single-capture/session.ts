// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Live camera view session — validates the end-to-end frame path. Opens the
// camera named by `state.serial`; switching serial tears down the previous lease.

import type { ServerSession } from "@orchestrator/runtime";
import { defineRigApp, type Rig, type Visit } from "@orchestrator/rig-app";
import { listCameraInfo } from "@orchestrator/camera";
import { cameraNodes } from "@orchestrator/graph-nodes";
import { createCaptureHelper, rawSingleShot } from "@orchestrator/capture-helper";
import { captureRecordCommands } from "@orchestrator/triple-app";
import { nodeId } from "@lib/orchestrator/graph-contract";
import { acquire, retryUntil, type CameraLease } from "@orchestrator/registry";
import { liveview } from "./contract";

export default function liveViewSession(): ServerSession<typeof liveview> {
  return defineRigApp("liveview", liveview, { open: openVisit });
}

/** One visit of the app; it leases the camera picked, one at a time. */
function openVisit(rig: Rig, s: ServerSession<typeof liveview>): Visit<typeof liveview> {
  const { scope } = rig;
  const graph = rig.graph();
  let lease: CameraLease | null = null;
  // The latest stream request; an older one releases whatever it opens.
  let request: AbortController | null = null;
  const opening = new Set<Promise<void>>();

  const capture = createCaptureHelper({
    connectors: () => s.connectors,
    id: nodeId.win("liveview", "capture"),
    graphInputs: {},
    camera: () => lease?.camera ?? null,
    snapshot: (reset, indexed) => lease && rawSingleShot({ reset, indexed, stackCount: 5 }),
    recordingActive: () => false,
    telemetry: (patch) => s.telemetry(patch),
  });
  capture.build();
  scope.defer(() => capture.stop());

  function show(next: CameraLease | null): void {
    graph.apply({});
    const previous = lease;
    // A shot under way keeps its camera to the end.
    if (previous) hold(capture.activeCapture.then(() => previous.release()));
    lease = next;
    s.telemetry({ picked: !!next });
    if (next) graph.apply({ nodes: cameraNodes(next.camera) });
  }

  function hold(work: Promise<void>): void {
    const done = work.finally(() => opening.delete(done));
    opening.add(done);
  }

  function stream(serial: string): void {
    request?.abort();
    request = null;
    show(null);
    if (!serial) return;
    const mine = new AbortController();
    request = mine;
    // Retry with backoff: a camera mid-release briefly fails to open.
    hold(retryUntil(() => acquire(serial), { signal: mine.signal })
      .then((held) => {
        if (request === mine) show(held);
        else held?.release();
      })
      .catch((e) => {
        if (request === mine) s.fail(e instanceof Error ? e.message : String(e));
      }));
  }

  scope.defer(async () => {
    stream("");
    await Promise.all(opening);
  });
  stream(s.state.serial);

  return {
    commands: {
      async refresh() {
        const cameras = await listCameraInfo();
        s.telemetry({ cameras });
        return cameras;
      },
      ...captureRecordCommands(() => capture, { active: false, start: async () => false, stop: async () => {} }),
    },
    busy: () => capture.capturing ? "capture in progress" : null,
    watch: { serial: stream },
  };
}
