// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Live camera view session — validates the end-to-end frame path. Opens the
// camera named by `state.serial`; switching serial tears down the previous lease.

import { defineSession, type ServerSession } from "@orchestrator/runtime";
import { listCameraInfo } from "@orchestrator/camera";
import { applyGraph } from "@orchestrator/graph";
import { cameraNodes } from "@orchestrator/graph-nodes";
import { acquire, retryUntil, type CameraLease } from "@orchestrator/registry";
import { liveview } from "./contract";

export default function liveViewSession(): ServerSession<typeof liveview> {
  return defineSession("liveview", liveview, (s) => {
    let lease: CameraLease | null = null;
    let active = false;
    // The latest stream request; an older one releases whatever it opens.
    let request: AbortController | null = null;
    const opening = new Set<Promise<void>>();

    function show(next: CameraLease | null): void {
      applyGraph("liveview", {});
      lease?.release();
      lease = next;
      if (next) applyGraph("liveview", { nodes: cameraNodes(next.camera) });
    }

    function stream(serial: string): void {
      request?.abort();
      request = null;
      show(null);
      if (!serial || !active) return;
      const mine = new AbortController();
      request = mine;
      // Retry with backoff: a camera mid-release briefly fails to open.
      const done = retryUntil(() => acquire(serial), { signal: mine.signal })
        .then((held) => {
          if (request === mine) show(held);
          else held?.release();
        })
        .catch((e) => {
          if (request === mine) s.fail(e instanceof Error ? e.message : String(e));
        })
        .finally(() => opening.delete(done));
      opening.add(done);
    }

    return {
      commands: {
        async refresh() {
          const cameras = await listCameraInfo();
          s.telemetry({ cameras });
          return cameras;
        },
      },
      watch: {
        serial: (value) => stream(value),
      },
      // Resume the selected stream on re-open; release the lease when idle.
      activate() {
        active = true;
        stream(s.state.serial);
      },
      async idle() {
        active = false;
        stream("");
        await Promise.all(opening);
      },
    };
  });
}
