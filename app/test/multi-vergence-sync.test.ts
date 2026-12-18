// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { effectScope, reactive, shallowRef } from "vue";
import { expect, it, vi } from "vitest";
import type { Session, StreamPayload } from "@lib/orchestrator/client";
import { idleRolling, type MultiFoveaContract, type TargetExposure } from "@modules/multi-fovea/contract";
import { rigTargets } from "@modules/multi-fovea/planner/defaults";
import { useStereoAdjustment } from "@modules/multi-fovea/stereo-adjust";

const { postMessage } = vi.hoisted(() => ({ postMessage: vi.fn() }));
vi.mock("@modules/multi-fovea/stereo-adjust.worker.ts?worker&inline", () => ({
  default: class { postMessage = postMessage; terminate() {} },
}));

it("uses the nearest calibrated wide image after a delayed fovea decode", () => {
  const scope = effectScope();
  const source = { kind: "pipe", id: "wide/undistort" } as const;
  const frame = shallowRef<StreamPayload>();
  const session = {
    state: { undistortPipe: source.id },
    telemetry: reactive({ rolling: { ...idleRolling(), phase: "running",
      targets: [{ ...rigTargets()[0], autoVergence: true }] } }),
    call: vi.fn(async () => {}),
  } as unknown as Session<MultiFoveaContract>;
  try {
    const adjustment = scope.run(() => useStereoAdjustment(session, () => frame.value))!;
    for (let i = 0; i < 8; i++) {
      frame.value = { data: new Uint8Array(16).fill(i).buffer, channels: 4, shape: [2, 2],
        meta: { deviceTimestamp: BigInt(100_000 + 33_399 * i) * 1000n }, source };
    }
    const exposure: TargetExposure = { id: "A", revision: 1, run: 1, visit: 1, marker: 0, paired: false,
      endUs: 123_000, scheduledTriggerUs: 0, pulseUs: 1, eyes: ["L"],
      wideVergence: { atUs: 128_000, center: { x: 1, y: 1 }, velocityPxPerUs: { x: .001, y: 0 }, eyes: { L: {
        center: { x: 1, y: 1 }, scale: { x: 1, y: 1 }, inverseHomography: [], toe: 0,
      } } } };
    postMessage.mockImplementationOnce(data => structuredClone(data));
    adjustment.object(reactive(exposure), "L", frame.value!);
    expect(session.call).not.toHaveBeenCalled();
    expect(postMessage).toHaveBeenCalledTimes(1);
    const { wide, crop } = postMessage.mock.calls[0][0];
    expect(crop.center.x).toBeCloseTo(6.399);
    expect(wide.channels).toBe(1);
    expect(Array.from(new Uint8Array(wide.data))).toEqual([1, 1, 1, 1]);
  } finally {
    scope.stop();
  }
});

it("recovers when posting a worker request throws", () => {
  postMessage.mockClear();
  postMessage.mockImplementationOnce(() => { throw new DOMException("Data could not be cloned", "DataCloneError"); });
  const session = {
    telemetry: reactive({ rolling: idleRolling() }),
    call: vi.fn(async () => {}),
  } as unknown as Session<MultiFoveaContract>;
  const scope = effectScope();
  try {
    const adjustment = scope.run(() => useStereoAdjustment(session))!;
    const raster: StreamPayload = { data: new ArrayBuffer(16), channels: 4, shape: [2, 2] };
    adjustment.stereo("B", 1, raster, raster, 1, 1, 0);
    adjustment.stereo("B", 1, raster, raster, 2, 1, 0);
    expect(postMessage).toHaveBeenCalledTimes(2);
    expect(session.call).toHaveBeenCalledWith("observeStereo", expect.objectContaining({ visit: 1, match: null }));
  } finally {
    scope.stop();
  }
});
