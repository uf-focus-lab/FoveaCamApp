// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// Which reason stops a Start, and which exposures the armed cameras refuse.

import { describe, expect, it } from "vitest";
import type { TriggeredTiming } from "@lib/camera-timing";
import { MotionStatusError, statusOf } from "@lib/motion-status";
import { startRefusal, validateTiming } from "@modules/mirror-link/scan-checks";
import type { AppliedScan } from "@modules/mirror-link/scan-program";

function start(answers: Partial<Record<"cameras" | "controller" | "steerable" | "calibrated", boolean>>) {
  const asked: string[] = [];
  const ask = (part: keyof typeof answers) => () => { asked.push(part); return answers[part] ?? true; };
  return { refusal: startRefusal({
    cameras: ask("cameras"), controller: ask("controller"), steerable: ask("steerable"), calibrated: ask("calibrated"),
  }), asked };
}

describe("a Start", () => {
  it("is refused by the first part missing, and asks no further", () => {
    expect(start({ cameras: false, controller: false })).toEqual({ refusal: { status: { kind: "noCameras" } }, asked: ["cameras"] });
    expect(start({ controller: false, steerable: false })).toEqual({ refusal: { status: { kind: "noController" } }, asked: ["cameras", "controller"] });
    expect(start({ steerable: false, calibrated: false })).toEqual({ refusal: { status: null }, asked: ["cameras", "controller", "steerable"] });
    expect(start({ calibrated: false })).toEqual({
      refusal: { status: { kind: "uncalibrated", detail: "mirror" } }, asked: ["cameras", "controller", "steerable", "calibrated"],
    });
  });

  it("goes ahead with every part there", () => {
    expect(start({}).refusal).toBeNull();
  });
});

describe("the armed camera", () => {
  const scan = (mode: string, tOffsetsUs = [0]) => ({
    plan: { mode }, periodUs: 20_000, windows: tOffsetsUs.map(tOffsetUs => ({ tOffsetUs, pulseUs: 1000 })),
  }) as unknown as AppliedScan;
  const timing = (exposure_us = 1000): TriggeredTiming => ({ exposure_mode: "Timed", exposure_us, frame_rate: 50 });
  const limits = { frame_rate_max: 200, readout_us: 0 } as unknown as Parameters<typeof validateTiming>[3];
  const refused = (...args: Parameters<typeof validateTiming>) => {
    try { validateTiming(...args); return null; } catch (e) {
      expect(e).toBeInstanceOf(MotionStatusError);
      const { kind, eye } = statusOf(e);
      return [kind, eye];
    }
  };

  it("takes a scan that fits it", () => {
    for (const mode of ["ellipse", "sawtooth", "zigzag"]) expect(refused("L", scan(mode), timing(), limits)).toBeNull();
  });

  it("refuses every scan above its rate", () => {
    for (const mode of ["ellipse", "sawtooth", "zigzag"])
      expect(refused("R", scan(mode), timing(), { ...limits, frame_rate_max: 40 })).toEqual(["cameraRate", "R"]);
  });

  it("refuses a Ring and a Snake an exposure that misses the window; a Sawtooth runs", () => {
    expect(refused("L", scan("ellipse"), timing(5000), limits)).toEqual(["exposure", "L"]);
    expect(refused("L", scan("zigzag"), timing(5000), limits)).toEqual(["exposure", "L"]);
    expect(refused("L", scan("sawtooth"), timing(5000), limits)).toBeNull();
  });

  it("refuses a Snake whose windows leave no time to read the sensor", () => {
    const slow = { ...limits, readout_us: 9500 };
    expect(refused("L", scan("zigzag", [0, 10_000]), timing(), slow)).toEqual(["readout", "L"]);
    expect(refused("L", scan("zigzag", [0]), timing(), slow)).toBeNull();
  });
});
