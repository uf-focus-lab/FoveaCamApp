// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { effectScope, reactive } from "vue";
import { expect, it, vi } from "vitest";
import type { Session } from "@lib/orchestrator/client";
import type { Raster } from "@modules/multi-fovea/raster";
import { idleRolling, type MultiFoveaContract, type TargetExposure } from "@modules/multi-fovea/contract";
import { rigTargets } from "./helpers/rig-targets";
import { useStereoAdjustment } from "@modules/multi-fovea/stereo-adjust";

const { postMessage, wide } = vi.hoisted(() => ({
  postMessage: vi.fn(), wide: { each: undefined as undefined | ((...args: unknown[]) => void) },
}));
vi.mock("@lib/orchestrator/client", () => ({ usePipeHeld: (_id: unknown, _options: unknown, each: never) => void (wide.each = each) }));
const settle = () => new Promise((resolve) => setTimeout(resolve));
vi.mock("@lib/surface/client", () => ({ openHelper: () => ({ postMessage, terminate() {} }) }));

it("uses the nearest calibrated wide image after a delayed fovea frame", async () => {
  const scope = effectScope();
  const session = {
    state: { undistortPipe: "wide/undistort" },
    telemetry: reactive({ rolling: { ...idleRolling(), phase: "running",
      targets: [{ ...rigTargets()[0], autoVergence: true }] } }),
    call: vi.fn(async () => {}),
  } as unknown as Session<MultiFoveaContract>;
  try {
    const adjustment = scope.run(() => useStereoAdjustment(session))!;
    const raster = (value: number): Raster => ({ data: new Uint8Array(16).fill(value).buffer, width: 2, height: 2, format: "rgba8" });
    const held = { pixels: async (seq: number) => raster(seq) };
    for (let seq = 0; seq < 8; seq++)
      wide.each!(held, 2, 2, { seq, deviceTimestamp: BigInt(100_000 + 33_399 * seq) * 1000n }, false);
    const exposure: TargetExposure = { id: "A", revision: 1, paired: false, eyes: ["L"],
      record: { id: 1, status: "Ok" } as TargetExposure["record"],
      wideVergence: { atUs: 128_000, center: { x: 1, y: 1 }, velocityPxPerUs: { x: .001, y: 0 }, eyes: { L: {
        center: { x: 1, y: 1 }, scale: { x: 1, y: 1 }, inverseHomography: [], toe: 0,
      } } } };
    postMessage.mockImplementationOnce(data => structuredClone(data));
    adjustment.object(reactive(exposure), "L", Promise.resolve(raster(7)));
    await settle();
    expect(session.call).not.toHaveBeenCalled();
    expect(postMessage).toHaveBeenCalledTimes(1);
    const { wide: matched, crop } = postMessage.mock.calls[0][0];
    expect(crop.center.x).toBeCloseTo(6.399);
    expect(new Uint8Array(matched.data)[0]).toBe(1);
  } finally {
    scope.stop();
  }
});

it("recovers when posting a worker request throws", async () => {
  postMessage.mockClear();
  postMessage.mockImplementationOnce(() => { throw new DOMException("Data could not be cloned", "DataCloneError"); });
  const session = {
    telemetry: reactive({ rolling: idleRolling() }),
    call: vi.fn(async () => {}),
  } as unknown as Session<MultiFoveaContract>;
  const scope = effectScope();
  try {
    const adjustment = scope.run(() => useStereoAdjustment(session))!;
    const raster = Promise.resolve<Raster>({ data: new ArrayBuffer(16), width: 2, height: 2, format: "rgba8" });
    adjustment.stereo("B", 1, raster, raster, 1);
    adjustment.stereo("B", 1, raster, raster, 2);
    await settle();
    expect(postMessage).toHaveBeenCalledTimes(2);
    expect(session.call).toHaveBeenCalledWith("observeStereo", expect.objectContaining({ exposureId: 1, match: null }));
  } finally {
    scope.stop();
  }
});
