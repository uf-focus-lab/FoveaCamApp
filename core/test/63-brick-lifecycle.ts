// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------

import assert from "node:assert/strict";
import { Aravis, Pipe, Testing, Topology } from "core";

const source = "test/brick/source";
const gray = "test/brick/monochrome";
const id = "test/brick/output";
const width = 128;
const height = 48;
const image = Object.assign(new Uint8Array(width * height * 4), {
  shape: [height, width],
  channels: 4,
});
const spec = {
  id,
  pixelFormat: "RGBA8",
  dtype: "U8" as const,
  width,
  height,
  channels: 4,
  stride: width * 4,
  bytesPerFrame: image.byteLength,
  ringDepth: 4,
};
const row = () => Topology.report().find((r) => r.id === id);
const eventually = async (ready: () => boolean) => {
  const deadline = Date.now() + 3000;
  while (!ready()) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${JSON.stringify(row())}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

Testing.createSource(source, image, 60);
Testing.createSource(gray, Object.assign(new Uint8Array(width * height), {
  shape: [height, width],
  channels: 1,
}), 60);
try {
  const cases = [
    ["undistort", [source], { homography: true }],
    ["fovea", [source], { rect: { x: 0, y: 0, width, height } }],
    ["scale", [source], { ratio: 1 }],
    ["composite", [source, source], { mode: "difference" }],
    ["flip", [source], { toleranceNs: 1n }],
    ["heatmap", [gray], {}],
    ["stereo", [source, source], { numDisparities: 16, matchScale: 1 }],
  ] as const;
  let lastEpoch = 0;
  for (const [kind, inputs, params] of cases) {
    const epoch = Pipe.advertise(kind === "stereo"
      ? { ...spec, pixelFormat: "Disparity32F", dtype: "F32", channels: 1 }
      : spec);
    try {
      assert.ok(epoch > lastEpoch, kind);
      lastEpoch = epoch;
      assert.throws(() => Aravis.attachBrick(kind, id, { inputs: ["missing"], params }));
      assert.equal(row()?.kind, "pipe", kind);
      assert.equal(Aravis.attachBrick(kind, id, { inputs, params }), true);
      assert.equal(row()?.state, "parked", kind);
      Pipe.connect(id);
      await eventually(() => row()?.state === "running"
        && Object.values(row()?.stats?.outputs ?? {}).some((s) => s.count > 0));
      Pipe.disconnect(id, epoch);
      await eventually(() => row()?.state === "parked");
      assert.equal(Aravis.detachBrick(id), true, kind);
      assert.equal(Aravis.detachBrick(id), false, kind);
    } finally {
      Aravis.detachBrick(id);
      Pipe.drop(id);
    }
  }
} finally {
  Testing.releaseSource(gray);
  Testing.releaseSource(source);
}
