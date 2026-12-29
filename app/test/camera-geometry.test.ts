// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { describe, expect, it } from "vitest";
import { geometryOf, readGeometry } from "@orchestrator/camera-geometry";
import type { CalibratedTriple } from "@orchestrator/calibration";
import { recordedNodes, tripleNodes } from "@orchestrator/graph-nodes";
import { mirrorLinkGraph } from "@modules/mirror-link/graph";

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

  it("describes all MirrorLink runs without asking a camera again, also one that is gone", () => {
    const cameras = { L: camera("L"), C: camera("C"), R: camera("R") };
    const leases = Object.fromEntries(Object.entries(cameras).map(([role, c]) => [role, { camera: c }]));
    const triple = { leases, undistort: { calibration: {} } } as unknown as CalibratedTriple;
    const rect = { x: 0, y: 0, width: 100, height: 100 }, dof = { pan: 1, verge: 1, v_shift: 1 };
    const describe = () => mirrorLinkGraph(triple, {
      rectified: new Set(["L", "R"]), acquiring: true,
      scan: { L: { pipeId: "camera/L/undistort/alternating/1", node: { kind: "alternating", params: { periodNs: 1n } } } },
      vergence: { strip: rect, scales: { ratio: 1, dsize: { width: 50, height: 50 } }, params: { scale: 1, baselineMm: 200, share: dof, limits: dof, minScore: 0 } },
      readers: new Map([["chip/L", { kind: "chip-decoder", eye: "L", pipe: "camera/L/undistort" }]]),
    });
    const first = describe();
    for (const { device } of Object.values(cameras)) Object.assign(device, { reads: 0, lost: true });
    expect(describe()).toEqual(first);
    expect(Object.values(cameras).map(({ device }) => device.reads)).toEqual([0, 0, 0]);
  });
});
