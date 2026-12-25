// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// One camera's native target detector, and who waits for its next result.

import { createTargetDetector, type TargetDetector, type TargetDetectorResult } from "core/Vision";
import type { Camera } from "core/Aravis";
import { ConnectorError, connectorError } from "@lib/connector/types";
import { nodeId } from "@lib/orchestrator/graph-contract";
import type { TargetLayout } from "@lib/target-pattern";

const NO_FRAMES_MS = 3_000;

export interface DetectorFeed {
  setLayout(layout: TargetLayout): void;
  /** The first result whose exposure began after `after`. */
  next(after: bigint, exposureUs: number, signal: AbortSignal): Promise<TargetDetectorResult>;
  close(): Promise<void>;
}

export function createDetectorFeed(camera: Camera, markerScale: number): DetectorFeed {
  let detector: TargetDetector | null = null, results: AsyncIterator<TargetDetectorResult> | null = null;
  let latest: TargetDetectorResult | null = null, ended: ConnectorError | null = null, pump: Promise<void> = Promise.resolve();
  const waiting = new Set<() => void>(), wake = () => { for (const look of [...waiting]) look(); };

  async function read(from: AsyncIterator<TargetDetectorResult>): Promise<void> {
    try {
      for (let it = await from.next(); !it.done; it = await from.next()) {
        latest = it.value;
        wake();
      }
      ended ??= new ConnectorError("not_ready", "The camera stopped.");
    } catch (error) {
      ended ??= connectorError(error);
    }
    wake();
  }

  return {
    setLayout(layout) {
      latest = null;
      if (detector) return detector.setLayout(layout);
      detector = createTargetDetector(camera, { layout, markerScale, name: nodeId.target(camera.serial) });
      results = detector[Symbol.asyncIterator]();
      pump = read(results);
    },
    next: (after, exposureUs, signal) => new Promise((resolve, reject) => {
      const half = BigInt(Math.round(exposureUs * 500));
      const settle = (done: () => void) => {
        waiting.delete(look);
        clearTimeout(timer);
        signal.removeEventListener("abort", look);
        done();
      };
      const look = () => {
        if (signal.aborted) settle(() => reject(connectorError(signal.reason)));
        else if (ended) settle(() => reject(ended!));
        else if (latest && latest.exposureMidpoint - half > after) settle(() => resolve(latest!));
      };
      const timer = setTimeout(() => settle(() => reject(new ConnectorError("no_frames", `Camera ${camera.serial} delivers no frames.`))), NO_FRAMES_MS + exposureUs / 500);
      signal.addEventListener("abort", look);
      waiting.add(look);
      look();
    }),
    async close() {
      ended ??= new ConnectorError("app_closed", "The run ended.");
      wake();
      await results?.return?.();
      await pump;
      detector?.release();
      detector = null;
    },
  };
}
