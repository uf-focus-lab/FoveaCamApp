// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { effectScope, reactive, shallowRef } from "vue";
import { expect, it, vi } from "vitest";
import { idleRolling } from "@modules/multi-fovea/contract";
import type { Session } from "@lib/orchestrator/client";
import type { MultiFoveaContract } from "@modules/multi-fovea/contract";

const usePipeFrame = vi.hoisted(() => vi.fn());
vi.mock("@lib/orchestrator/client", () => ({ usePipeFrame, usePipeView: () => { throw new Error("a view sheds frames the gain and vergence loops need"); } }));
vi.mock("@modules/multi-fovea/stereo-adjust", () => ({ useStereoAdjustment: () => ({ stereo: vi.fn(), object: vi.fn() }) }));
vi.mock("@modules/multi-fovea/raw-gain.worker.ts?worker&inline", () => ({ default: class {} }));
vi.mock("@modules/multi-fovea/frame-routing", () => ({
  TargetFrames: vi.fn(function (this: { sync(): void }) { this.sync = () => {}; }),
}));

it("leaves gain and stereo feedback to the main view when a gallery focuses one target", async () => {
  usePipeFrame.mockImplementation(() => shallowRef(null));
  const { useTargetFrames } = await import("@modules/multi-fovea/target-frames");
  const { TargetFrames } = await import("@modules/multi-fovea/frame-routing");
  const session = { state: reactive({ serials: {} }), telemetry: reactive({ rolling: idleRolling() }),
    call: vi.fn(async () => {}) } as unknown as Session<MultiFoveaContract>;
  const scope = effectScope();
  scope.run(() => {
    useTargetFrames(session);
    useTargetFrames(session, () => "A");
  });
  expect(usePipeFrame).toHaveBeenCalledTimes(4);
  const [main, gallery] = vi.mocked(TargetFrames).mock.calls;
  expect(main[2]).toBeTypeOf("function");
  expect(main[4]).toBeTypeOf("function");
  expect(gallery[2]).toBeUndefined();
  expect(gallery[4]).toBeUndefined();
  expect(main[6]).toBeTypeOf("function");
  expect(gallery[6]).toBeUndefined();
  scope.stop();
});
