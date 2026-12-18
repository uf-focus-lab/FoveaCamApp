// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { describe, expect, it } from "vitest";
import { SETTLE_MS, steer } from "@modules/calibrate-dynamics/aim";

/** A live follow as the controller streams it: the command jumps, the
 *  modelled mirror arrives after `lagMs`, and `held` never applies. */
function liveLease(lagMs: number) {
  const target = { L: { x: 0, y: 0 }, R: { x: 0, y: 0 } };
  let since = performance.now();
  return {
    follow(eye: "L" | "R", { volts }: { volts: { x: number; y: number } }) { target[eye] = volts; since = performance.now(); },
    poseAt() {
      const arrived = performance.now() - since >= lagMs;
      const eye = (v: { x: number; y: number }) =>
        ({ held: false, volts: v, mirror: { volts: arrived ? v : { x: 0, y: 0 }, rate: { x: 0, y: 0 } } });
      return { left: eye(target.L), right: eye(target.R) };
    },
  } as unknown as Parameters<typeof steer>[0];
}

const to = { left: { x: 0.3, y: -0.2 }, right: { x: -0.1, y: 0.4 } };

describe("steer", () => {
  it("arrives on a live stream once the modelled mirror has rested at the target", async () => {
    const start = performance.now();
    await steer(liveLease(30), to, AbortSignal.timeout(2_000));
    expect(performance.now() - start).toBeGreaterThanOrEqual(30 + SETTLE_MS);
  });

  it("names the eye, target and pose when the mirror never arrives", async () => {
    await expect(steer(liveLease(Infinity), to, AbortSignal.timeout(2_000), 200)).rejects.toThrow(
      "L mirror did not settle at (0.300, -0.200) V within 0.2 s · command (0.300, -0.200) V, mirror (0.000, 0.000) V");
  });
});
