// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// One camera's native target detector, and who waits for its next result.

import { targetDetector, type TargetDetectorResult } from "core/Vision";
import { ConnectorError, connectorError } from "@lib/connector/types";
import { nodeId } from "@lib/orchestrator/graph-contract";

const NO_FRAMES_MS = 3_000;

export interface DetectorFeed {
  /** The layout changed: what was seen before does not count. Call it once the
   *  detector's node runs. */
  restart(): void;
  /** The first result whose exposure began after `after`. */
  next(after: bigint, exposureUs: number, signal: AbortSignal): Promise<TargetDetectorResult>;
  /** Settles once the node has gone. */
  close(): Promise<void>;
}

/** Reads the target detector node of the camera with this serial. */
export function createDetectorFeed(serial: string): DetectorFeed {
  let reading = false;
  let latest: TargetDetectorResult | null = null, ended: ConnectorError | null = null, pump: Promise<void> = Promise.resolve();
  const waiting = new Set<() => void>(), wake = () => { for (const look of [...waiting]) look(); };

  async function read(): Promise<void> {
    try {
      for await (const result of targetDetector(nodeId.target(serial))) {
        latest = result;
        wake();
      }
      ended ??= new ConnectorError("not_ready", "The camera stopped.");
    } catch (error) {
      ended ??= connectorError(error);
    }
    wake();
  }

  return {
    restart() {
      latest = null;
      if (!reading) pump = read();
      reading = true;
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
      const timer = setTimeout(() => settle(() => reject(new ConnectorError("no_frames", `Camera ${serial} delivers no frames.`))), NO_FRAMES_MS + exposureUs / 500);
      signal.addEventListener("abort", look);
      waiting.add(look);
      look();
    }),
    async close() {
      ended ??= new ConnectorError("app_closed", "The run ended.");
      wake();
      await pump;
    },
  };
}
