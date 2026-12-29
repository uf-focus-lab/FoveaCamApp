// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// A camera's pixel format is written while nothing streams it.

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Camera } from "core/Aravis";
import { changePixelFormat } from "@modules/manage-cameras/pixel-format";
import { geometryOf } from "@orchestrator/camera-geometry";
import { applyGraph, graphReport } from "@orchestrator/graph";
import { cameraNodes, type Nodes } from "@orchestrator/graph-nodes";

const declare = (nodes: Nodes) => void applyGraph("app", { nodes });
const streams = () => graphReport().map(({ id }) => id).sort();
const both = ["camera/A", "camera/A/convert"];

/** Locked, as a device is, while its stream runs and for `lateMs` after it. */
function lockedCamera(lateMs = 0) {
  let format = "BayerRG8", freeAt = 0;
  return {
    serial: "A", getFeatureInt: () => 16,
    get pixel_format() { return format; },
    set pixel_format(next: string) {
      if (streams().length) freeAt = Infinity;
      else if (freeAt === 0) freeAt = Date.now() + lateMs;
      if (Date.now() < freeAt) throw new Error("access-denied");
      format = next;
    },
  } as unknown as Camera;
}

async function change(camera: Camera) {
  declare(cameraNodes(camera));
  const outcome = changePixelFormat(camera, "BayerRG12p", declare).then(() => "written", (error: Error) => error.message);
  await vi.runAllTimersAsync();
  return outcome;
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { applyGraph("app", {}); vi.useRealTimers(); });

it("stops the camera's stream for the write and streams the new format after it", async () => {
  const camera = lockedCamera();
  expect(await change(camera)).toBe("written");
  expect(geometryOf(camera).pixel_format).toBe("BayerRG12p");
  expect(streams()).toEqual(both);
});

it("waits for a device that stays locked a moment after its stream", async () => {
  expect(await change(lockedCamera(600))).toBe("written");
});

it("throws the refusal and streams the old format again", async () => {
  const camera = lockedCamera(60_000);
  expect(await change(camera)).toBe("access-denied");
  expect(camera.pixel_format).toBe("BayerRG8");
  expect(streams()).toEqual(both);
});
