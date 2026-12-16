// Every brick wrapper shares one lifecycle: advertise, attach (rolled back on
// failure), retire as detach then unadvertise. One table pins it per kind.

import { describe, expect, it } from "vitest";
import type { PipeSpec } from "@lib/orchestrator/pipe-contract";
import { createBrick, frameSpec } from "@orchestrator/brick";
import { createHeatmapPipe } from "@orchestrator/heatmap-pipe";
import { createScalePipe } from "@orchestrator/scale-pipe";
import { createSlicePipe } from "@orchestrator/slice-pipe";
import {
  createStereoPipe,
  SIGNED_DISPARITY_HEATMAP_RANGE,
  SIGNED_DISPARITY_WINDOW,
} from "@orchestrator/stereo-pipe";
import { createCompositePipe } from "@orchestrator/composite-pipe";
import { createCompressPipe } from "@orchestrator/compress-pipe";
import { createFlipPipe } from "@orchestrator/flip-pipe";
import {
  advertiseHomographyUndistortPipe,
  advertiseUndistortPipe,
  retireUndistortPipe,
} from "@orchestrator/undistort-pipe";
import { advertiseCameraPipe, retireCameraPipe } from "@orchestrator/registry";
import { createRawPipeRegistry } from "@orchestrator/raw-pipe";
import type { CameraCalibration } from "core/Vision";

type Call = [string, ...unknown[]];

/** A seam whose every method logs; `failAttach` makes attach throw. */
function recordingSeam(failAttach = false) {
  const log: Call[] = [];
  const rec =
    (name: string) =>
    (...args: unknown[]) => {
      log.push([name, ...args]);
      if (name === "attach" && failAttach) throw new Error("attach failed");
    };
  const seam = {
    advertise: (spec: PipeSpec) => {
      rec("advertise")(spec);
      return 1;
    },
    unadvertise: rec("unadvertise"),
    attach: rec("attach"),
    detach: rec("detach"),
    retune: rec("retune"),
    steer: rec("steer"),
    pushAnchor: rec("pushAnchor"),
    probe: () => null,
  };
  return { seam, log };
}

const camera = {
  serial: "SN1",
  getFeatureInt: (k: string) => (k === "Width" ? 640 : k === "Height" ? 480 : 0),
  pixel_format: "BayerRG8",
};
const rgba = (id: string, w: number, h: number, max?: [number, number]) => ({
  id,
  pixelFormat: "RGBA8",
  dtype: "U8",
  width: w,
  height: h,
  channels: 4,
  stride: w * 4,
  bytesPerFrame: w * h * 4,
  ringDepth: 4,
  ...(max ? { maxWidth: max[0], maxHeight: max[1], maxBytes: max[0] * max[1] * 4 } : {}),
});
const rawSpec = {
  id: "camera/SN1/raw",
  pixelFormat: "BayerRG12p",
  dtype: "U16" as const,
  width: 4,
  height: 2,
  channels: 1,
  stride: 8,
  bytesPerFrame: 16,
  significantBits: 12,
  ringDepth: 8,
};
const cal = {} as CameraCalibration;
type Seam = ReturnType<typeof recordingSeam>["seam"];

const cases: Array<{
  kind: string;
  build(seam: Seam): { pipeId: string; retire(): void };
  spec: Record<string, unknown>;
  attach: unknown[];
  detach: unknown[];
}> = [
  {
    kind: "heatmap",
    build: (s) => createHeatmapPipe(s, "src", "h", { maxWidth: 8, maxHeight: 6, params: { min: 1 } }),
    spec: rgba("h", 8, 6, [8, 6]),
    attach: ["src", "h", { min: 1 }],
    detach: ["h"],
  },
  {
    kind: "scale",
    build: (s) =>
      createScalePipe(s, "src", "s", { params: { ratio: 0.5 }, maxWidth: 10, maxHeight: 8, width: 5.4, height: 4 }),
    spec: rgba("s", 5, 4, [10, 8]),
    attach: ["src", "s", { ratio: 0.5 }],
    detach: ["s"],
  },
  {
    kind: "slice",
    build: (s) =>
      createSlicePipe(s, "src", "c", { rect: { x: 1, y: 2, width: 3, height: 4 }, maxWidth: 16, maxHeight: 16 }),
    spec: rgba("c", 3, 4, [16, 16]),
    attach: ["src", "c", { rect: { x: 1, y: 2, width: 3, height: 4 } }],
    detach: ["c"],
  },
  {
    kind: "stereo",
    build: (s) => createStereoPipe(s, "L", "R", "d", { maxWidth: 8, maxHeight: 4, params: SIGNED_DISPARITY_WINDOW }),
    spec: {
      id: "d",
      pixelFormat: "Disparity32F",
      dtype: "F32",
      width: 8,
      height: 4,
      channels: 1,
      stride: 32,
      bytesPerFrame: 128,
      ringDepth: 4,
      maxWidth: 8,
      maxHeight: 4,
      maxBytes: 128,
    },
    attach: ["L", "R", "d", SIGNED_DISPARITY_WINDOW],
    detach: ["d"],
  },
  {
    kind: "composite",
    build: (s) => createCompositePipe(s, "L", "R", "a", { maxWidth: 8, maxHeight: 4 }),
    spec: rgba("a", 8, 4, [8, 4]),
    attach: ["L", "R", "a", {}],
    detach: ["a"],
  },
  {
    kind: "compress",
    build: (s) => createCompressPipe(s, rawSpec, { level: 1 }),
    spec: {
      ...rawSpec,
      id: "camera/SN1/raw/zlib",
      pixelFormat: "BayerRG12p/zlib",
      dtype: "U16",
      maxWidth: 8,
      maxHeight: 2,
      maxBytes: 16 + 13,
    },
    attach: ["camera/SN1/raw", "camera/SN1/raw/zlib", { level: 1 }],
    detach: ["camera/SN1/raw/zlib"],
  },
  {
    kind: "flip",
    build: (s) => createFlipPipe(s, "src", rgba("src", 4, 4) as PipeSpec, "f", { toleranceNs: 5n }),
    spec: rgba("f", 4, 4),
    attach: ["src", "f", { toleranceNs: 5n }],
    detach: ["f"],
  },
  {
    kind: "undistort (intrinsic)",
    build: (s) => {
      const id = advertiseUndistortPipe(s, camera, cal);
      return { pipeId: id, retire: () => retireUndistortPipe(s, id) };
    },
    spec: rgba("camera/SN1/undistort", 640, 480),
    attach: ["camera/SN1/convert", "camera/SN1/undistort", { cal }],
    detach: ["camera/SN1/undistort"],
  },
  {
    kind: "undistort (homography)",
    build: (s) => {
      const id = advertiseHomographyUndistortPipe(s, camera, { ringCapacity: 64, transparentBorder: true });
      return { pipeId: id, retire: () => retireUndistortPipe(s, id) };
    },
    spec: rgba("camera/SN1/undistort", 640, 480),
    attach: ["camera/SN1/convert", "camera/SN1/undistort", { homography: true, ringCapacity: 64, transparentBorder: true }],
    detach: ["camera/SN1/undistort"],
  },
  {
    kind: "convert",
    build: (s) => {
      const id = advertiseCameraPipe(s, camera);
      return { pipeId: id, retire: () => retireCameraPipe(s, id) };
    },
    spec: rgba("camera/SN1/convert", 640, 480),
    attach: [camera, "camera/SN1/convert"],
    detach: ["camera/SN1/convert"],
  },
  {
    kind: "raw",
    build: (s) => {
      const lease = createRawPipeRegistry(s).acquire({ kind: "raw", camera, pipeId: rawSpec.id, spec: rawSpec });
      return { pipeId: lease.pipeId, retire: () => lease.release() };
    },
    spec: rawSpec,
    attach: ["raw", camera, rawSpec.id],
    detach: ["raw", rawSpec.id],
  },
  {
    kind: "raw12p",
    build: (s) => {
      const spec = { ...rawSpec, id: "camera/SN1/raw12p" };
      const lease = createRawPipeRegistry(s).acquire({ kind: "raw12p", camera, pipeId: spec.id, spec });
      return { pipeId: lease.pipeId, retire: () => lease.release() };
    },
    spec: { ...rawSpec, id: "camera/SN1/raw12p" },
    attach: ["raw12p", camera, "camera/SN1/raw12p"],
    detach: ["raw12p", "camera/SN1/raw12p"],
  },
];

describe.each(cases)("$kind brick", ({ build, spec, attach, detach }) => {
  it("advertises the spec, then attaches", () => {
    const { seam, log } = recordingSeam();
    build(seam);
    expect(log).toEqual([
      ["advertise", spec],
      ["attach", ...attach],
    ]);
  });

  it("un-advertises and rethrows when the attach throws", () => {
    const { seam, log } = recordingSeam(true);
    expect(() => build(seam)).toThrow("attach failed");
    expect(log.at(-1)).toEqual(["unadvertise", spec.id]);
  });

  it("retires as detach, then unadvertise", () => {
    const { seam, log } = recordingSeam();
    const brick = build(seam);
    log.length = 0;
    brick.retire();
    expect(log).toEqual([
      ["detach", ...detach],
      ["unadvertise", spec.id],
    ]);
  });
});

describe("createBrick", () => {
  it("retire is idempotent and still un-advertises when detach throws", () => {
    const log: string[] = [];
    const brick = createBrick(
      { advertise: () => (log.push("advertise"), 1), unadvertise: () => void log.push("unadvertise") },
      frameSpec("x", 2, 2),
      () => void log.push("attach"),
      () => {
        log.push("detach");
        throw new Error("detach failed");
      },
    );
    expect(() => brick.retire()).toThrow("detach failed");
    brick.retire();
    expect(log).toEqual(["advertise", "attach", "detach", "unadvertise"]);
  });
});

describe("signed disparity window", () => {
  it("pins the heatmap range to the matcher window", () => {
    expect(SIGNED_DISPARITY_WINDOW).toEqual({ numDisparities: 512, minDisparity: -256 });
    expect(SIGNED_DISPARITY_HEATMAP_RANGE).toEqual({ min: -256, max: 255 });
  });
});
