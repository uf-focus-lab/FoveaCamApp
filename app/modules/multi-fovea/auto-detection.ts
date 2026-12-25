// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { watch } from "vue";
import { reportToTray } from "@lib/orchestrator/client";
import type { AutoDetection, DetectionFrame } from "./auto-detect";
import { openHelper } from "@lib/surface/client";
import { CHANNELS } from "@lib/surface/stages";
import type { Snapshot } from "@lib/surface/protocol";

/** Between two looks at the wide view. */
const LOOK_MS = 100;

export function useAutoDetection(
  enabled: () => boolean,
  look: () => Promise<Snapshot | null>,
  onDetections: (found: AutoDetection[]) => void,
  disable: () => void,
) {
  watch(enabled, (active, _, cleanup) => {
    if (!active) return;
    const worker = openHelper("led-detector");
    let live = true;
    let busy = false, sent = -Infinity;
    worker.onerror = event => {
      if (!live) return;
      reportToTray("multi-fovea", "LED detection failed: " + event.message);
      disable();
    };
    worker.onmessage = ({ data }: { data: AutoDetection[] }) => {
      if (!live) return;
      busy = false;
      if (performance.now() - sent <= 500) onDetections(data);
    };
    let seen: number | undefined;
    const timer = setInterval(async () => {
      if (busy) return;
      busy = true;
      const picture = await look();
      if (!live) return;
      const channels = picture ? CHANNELS[picture.format] : 0;
      if (!picture || ![1, 3, 4].includes(channels) || picture.format === "f32" || picture.meta.seq === seen)
        return void (busy = false);
      seen = picture.meta.seq;
      sent = performance.now();
      const { width, height, data } = picture;
      worker.postMessage({ width, height, channels, data } satisfies DetectionFrame, [data]);
    }, LOOK_MS);
    cleanup(() => {
      live = false;
      clearInterval(timer);
      worker.terminate();
    });
  }, { immediate: true, flush: "sync" });
}
