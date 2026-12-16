// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Stereo pipe seam plumbing + the signed window: the window constant BOTH
// sessions attach with, the params pass-through on attach/retune
// (including the throughput strategy params), and the advert/retire lifecycle.

import { describe, expect, it } from "vitest";
import {
  createStereoPipe,
  SIGNED_DISPARITY_HEATMAP_RANGE,
  SIGNED_DISPARITY_WINDOW,
  type StereoParams,
  type StereoPipeSeam,
} from "../orchestrator/stereo-pipe";
import type { PipeSpec } from "@lib/orchestrator/pipe-contract";

function fakeSeam() {
  const calls: {
    adverts: PipeSpec[];
    attaches: Array<{ left: string; right: string; pipeId: string; params: StereoParams }>;
    retunes: Array<{ pipeId: string; params: StereoParams }>;
    detached: string[];
    unadvertised: string[];
  } = { adverts: [], attaches: [], retunes: [], detached: [], unadvertised: [] };
  const seam: StereoPipeSeam = {
    advertise: (spec) => (calls.adverts.push(spec), 1),
    unadvertise: (pipeId) => void calls.unadvertised.push(pipeId),
    attach: (left, right, pipeId, params) =>
      void calls.attaches.push({ left, right, pipeId, params }),
    retune: (pipeId, params) => void calls.retunes.push({ pipeId, params }),
    detach: (pipeId) => void calls.detached.push(pipeId),
  };
  return { seam, calls };
}

describe("SIGNED_DISPARITY_WINDOW", () => {
  it("is the fixed symmetric −256…+255 window", () => {
    expect(SIGNED_DISPARITY_WINDOW).toEqual({
      numDisparities: 512,
      minDisparity: -256,
    });
  });

  it("derives the pinned heatmap normalization from the window (no drift)", () => {
    // min = the window floor; max = its ceiling (minDisparity + num − 1) — so
    // the invalid marker (minDisparity − 1) clamps to the floor color instead
    // of dragging the per-frame auto-min.
    expect(SIGNED_DISPARITY_HEATMAP_RANGE).toEqual({ min: -256, max: 255 });
    expect(SIGNED_DISPARITY_HEATMAP_RANGE.min).toBe(
      SIGNED_DISPARITY_WINDOW.minDisparity,
    );
    expect(SIGNED_DISPARITY_HEATMAP_RANGE.max).toBe(
      SIGNED_DISPARITY_WINDOW.minDisparity +
        SIGNED_DISPARITY_WINDOW.numDisparities -
        1,
    );
  });
});

describe("createStereoPipe", () => {
  it("advertises the F32 pipe and attaches with the passed params", () => {
    const { seam, calls } = fakeSeam();
    const h = createStereoPipe(seam, "camera/1/undistort", "camera/2/undistort", "stereo/scope", {
      maxWidth: 1440,
      maxHeight: 1080,
      params: SIGNED_DISPARITY_WINDOW,
    });
    expect(calls.adverts).toHaveLength(1);
    expect(calls.adverts[0]).toMatchObject({
      id: "stereo/scope",
      pixelFormat: "Disparity32F",
      dtype: "F32",
      maxWidth: 1440,
      maxHeight: 1080,
    });
    expect(calls.attaches).toEqual([
      {
        left: "camera/1/undistort",
        right: "camera/2/undistort",
        pipeId: "stereo/scope",
        params: { numDisparities: 512, minDisparity: -256 },
      },
    ]);
    // Live retune carries the FULL throughput param surface (stereo-throughput).
    h.retune({
      ...SIGNED_DISPARITY_WINDOW,
      algorithm: "bm",
      mode: "3way",
      matchScale: 2,
      wls: true,
      wlsLambda: 4000,
      wlsSigma: 1.0,
    });
    expect(calls.retunes[0]!.params).toMatchObject({
      numDisparities: 512,
      minDisparity: -256,
      algorithm: "bm",
      matchScale: 2,
      wls: true,
    });
    h.retire();
    expect(calls.detached).toEqual(["stereo/scope"]);
    expect(calls.unadvertised).toEqual(["stereo/scope"]);
  });
});
