// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { onScopeDispose } from "vue";
import type { Session, StreamPayload } from "@lib/orchestrator/client";
import type { MultiFoveaContract, StereoObservation } from "./contract";
import StereoWorker from "./stereo-adjust.worker.ts?worker&inline";

export function useStereoAdjustment(session: Session<MultiFoveaContract>) {
  let worker: Worker | undefined;
  let current: Omit<StereoObservation, "match"> | undefined;
  const queue = new Map<string, () => void>();

  function ready({ data: match }: MessageEvent<StereoObservation["match"]>) {
    if (current) void session.call("observeStereo", { ...current, match }).catch(() => {});
    current = undefined;
    queue.values().next().value?.();
  }
  onScopeDispose(() => {
    current = undefined;
    queue.clear();
    worker?.terminate();
  });

  return (id: string, revision: number, left: StreamPayload, right: StreamPayload,
          visit: number, run: number, marker: number) => {
    const [rows, width] = left.shape;
    if (!left.data || !right.data || left.channels !== 4 || right.channels !== 4 ||
        right.shape[0] !== rows || right.shape[1] !== width) return;
    const strip = session.telemetry.rolling.targets.find(t => t.id === id)?.program.kind === "strip";
    const height = Math.min(strip ? 640 : 192, rows);
    const start = Math.floor((rows - height) / 2) * width * 4;
    const end = start + height * width * 4;
    const next = () => {
      queue.delete(id);
      if (!worker) {
        worker = new StereoWorker();
        worker.onmessage = ready;
        worker.onerror = () => {
          worker?.terminate();
          worker = undefined;
          current = undefined;
          queue.clear();
        };
      }
      current = { id, revision, visit, run, marker };
      const a = left.data!.slice(start, end), b = right.data!.slice(start, end);
      const minScore = session.telemetry.rolling.targets.find(t => t.id === id)?.vergence?.minScore;
      worker.postMessage({ width, height, left: a, right: b, minScore, strip }, [a, b]);
    };
    if (current) queue.set(id, next);
    else next();
  };
}
