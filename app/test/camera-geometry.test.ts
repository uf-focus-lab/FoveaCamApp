// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { describe, expect, it } from "vitest";
import { geometryOf, readGeometry } from "@orchestrator/camera-geometry";
import type { CalibratedTriple } from "@orchestrator/calibration";
import { recordedNodes, tripleNodes } from "@orchestrator/graph-nodes";

function camera(serial: string) {
  const device = { reads: 0, lost: false, format: "BayerRG12p" };
  const read = <T>(value: T): T => {
    device.reads++;
    if (device.lost) throw new Error("device lost");
    return value;
  };
  return {
    device, serial,
    get pixel_format() { return read(device.format); },
    getFeatureInt: (name: string) => read(name === "Width" ? 1440 : 1080),
  };
}

describe("a leased camera's geometry", () => {
  it("is read once, and again by whoever writes the format", () => {
    const c = camera("C");
    readGeometry(c);
    expect([geometryOf(c), geometryOf(c)]).toEqual(Array(2).fill({ width: 1440, height: 1080, pixel_format: "BayerRG12p" }));
    expect(c.device.reads).toBe(3);
    c.device.format = "BayerRG8";
    expect(readGeometry(c).pixel_format).toBe("BayerRG8");
    expect(geometryOf(c).pixel_format).toBe("BayerRG8");
  });

  it("describes a triple and its recording after a camera is gone", () => {
    const cameras = { L: camera("L"), C: camera("C"), R: camera("R") };
    for (const c of Object.values(cameras)) {
      readGeometry(c);
      Object.assign(c.device, { reads: 0, lost: true });
    }
    const leases = Object.fromEntries(Object.entries(cameras).map(([role, c]) => [role, { camera: c }]));
    const triple = { leases, undistort: { calibration: {} } } as unknown as CalibratedTriple;
    expect(Object.keys(tripleNodes(triple).nodes)).toHaveLength(9);
    expect(Object.keys(recordedNodes(cameras, () => true, "raw12p").streams)).toEqual(["L", "C", "R"]);
    expect(Object.values(cameras).map(({ device }) => device.reads)).toEqual([0, 0, 0]);
  });
});
