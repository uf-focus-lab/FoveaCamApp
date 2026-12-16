// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { expect, it, vi } from "vitest";
import { effectScope, nextTick, ref, shallowRef } from "vue";
import { reportToTray, type StreamPayload } from "@lib/orchestrator/client";
import type { AutoDetection } from "@modules/multi-fovea/auto-detect";
import { useAutoDetection } from "@modules/multi-fovea/auto-detection";

const workers = vi.hoisted(() => [] as Array<{
  onmessage?: (event: { data: AutoDetection[] }) => void;
  onerror?: (event: { message: string }) => void;
  postMessage: ReturnType<typeof vi.fn>;
  terminate: ReturnType<typeof vi.fn>;
}>);
vi.mock("@modules/multi-fovea/auto-detect.worker.ts?worker&inline", () => ({
  default: class {
    postMessage = vi.fn();
    terminate = vi.fn();
    constructor() { workers.push(this); }
  },
}));
vi.mock("@lib/orchestrator/client", () => ({ reportToTray: vi.fn() }));

it("starts a new worker on each run and discards callbacks from a stopped run", async () => {
  const scope = effectScope();
  const running = ref(false);
  const frame = shallowRef<StreamPayload>();
  const detections = vi.fn();
  const disable = vi.fn();
  const found = [{ id: 1, kind: "ring", x: 0, y: 0, angleDeg: 0 }] as const;
  const payload = () => ({ channels: 1, shape: [1, 1], data: new ArrayBuffer(1) }) as StreamPayload;
  scope.run(() => useAutoDetection(() => running.value, () => frame.value, detections, disable));
  try {
    expect(workers).toHaveLength(0);
    running.value = true;
    frame.value = payload();
    await nextTick();
    const [old] = workers;
    expect(old.postMessage).toHaveBeenCalledOnce();

    running.value = false;
    running.value = true;
    const current = workers[1];
    expect(old.terminate).toHaveBeenCalledOnce();
    expect(current.postMessage).not.toHaveBeenCalled();
    old.onmessage?.({ data: [...found] });
    old.onerror?.({ message: "Late worker error" });
    expect(detections).not.toHaveBeenCalled();
    expect(reportToTray).not.toHaveBeenCalled();
    expect(disable).not.toHaveBeenCalled();

    frame.value = payload();
    await nextTick();
    expect(current.postMessage).toHaveBeenCalledOnce();
    current.onmessage?.({ data: [...found] });
    expect(detections).toHaveBeenCalledExactlyOnceWith(found);
  } finally {
    scope.stop();
  }
  expect(workers[1].terminate).toHaveBeenCalledOnce();
});
