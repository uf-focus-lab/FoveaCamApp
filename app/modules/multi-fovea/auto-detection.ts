// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { watch } from "vue";
import { reportToTray, type StreamPayload } from "@lib/orchestrator/client";
import type { AutoDetection, DetectionFrame } from "./auto-detect";
import DetectionWorker from "./auto-detect.worker.ts?worker&inline";

export function useAutoDetection(
  enabled: () => boolean,
  frame: () => StreamPayload | null | undefined,
  onDetections: (found: AutoDetection[]) => void,
  disable: () => void,
) {
  watch(enabled, (active, _, cleanup) => {
    if (!active) return;
    const worker = new DetectionWorker();
    let live = true;
    let busy = false, sent = -Infinity;
    worker.onerror = event => {
      if (!live) return;
      reportToTray("multi-fovea", "LED detection failed: " + event.message);
      disable();
    };
    worker.onmessage = ({ data }: MessageEvent<AutoDetection[]>) => {
      if (!live) return;
      busy = false;
      if (performance.now() - sent <= 500) onDetections(data);
    };
    const stop = watch(frame, payload => {
      if (busy || !payload?.data || performance.now() - sent < 100) return;
      const { channels, shape: [height, width] } = payload;
      const size = width * height * channels;
      if (![1, 3, 4].includes(channels) || !size || payload.data.byteLength < size) return;
      const data = payload.data.slice(0, size);
      busy = true;
      sent = performance.now();
      worker.postMessage({ width, height, channels, data } satisfies DetectionFrame, [data]);
    });
    cleanup(() => {
      live = false;
      stop();
      worker.terminate();
    });
  }, { immediate: true, flush: "sync" });
}
