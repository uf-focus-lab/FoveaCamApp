// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { effectScope, ref } from "vue";
import { reportToTray } from "@lib/orchestrator/client";
import type { AutoDetection } from "@modules/multi-fovea/auto-detect";
import { useAutoDetection } from "@modules/multi-fovea/auto-detection";

const workers = vi.hoisted(() => [] as Array<{
  onmessage?: (event: { data: AutoDetection[] }) => void;
  onerror?: (event: { message: string }) => void;
  postMessage: ReturnType<typeof vi.fn>;
  terminate: ReturnType<typeof vi.fn>;
}>);
vi.mock("@lib/surface/client", () => ({
  openHelper: () => {
    const worker = { postMessage: vi.fn(), terminate: vi.fn() };
    workers.push(worker);
    return worker;
  },
}));
vi.mock("@lib/orchestrator/client", () => ({ reportToTray: vi.fn() }));

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

it("starts a new worker on each run and discards callbacks from a stopped run", async () => {
  const scope = effectScope();
  const running = ref(false);
  let seq = 1;
  const detections = vi.fn();
  const disable = vi.fn();
  const found = [{ id: 1, kind: "ring", x: 0, y: 0, angleDeg: 0 }] as const;
  const look = async () => ({ width: 1, height: 1, format: "gray8" as const, data: new ArrayBuffer(1), meta: { seq } });
  scope.run(() => useAutoDetection(() => running.value, look, detections, disable));
  try {
    expect(workers).toHaveLength(0);
    running.value = true;
    await vi.advanceTimersByTimeAsync(100);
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

    await vi.advanceTimersByTimeAsync(100);
    expect(current.postMessage).toHaveBeenCalledOnce();
    current.onmessage?.({ data: [...found] });
    expect(detections).toHaveBeenCalledExactlyOnceWith(found);
    // The same picture is not searched twice.
    await vi.advanceTimersByTimeAsync(300);
    expect(current.postMessage).toHaveBeenCalledOnce();
    seq++;
    await vi.advanceTimersByTimeAsync(100);
    expect(current.postMessage).toHaveBeenCalledTimes(2);
  } finally {
    scope.stop();
  }
  expect(workers[1].terminate).toHaveBeenCalledOnce();
});
