import { describe, expect, it } from "vitest";
import { idleRolling, rollingMerger, rollingPacker, type TargetExposure } from "@modules/multi-fovea/contract";

const exposure = (id: string) => ({ id, revision: 1 }) as unknown as TargetExposure;

describe("rolling telemetry stream", () => {
  it("sends each exposure once, by its place in the list after that", () => {
    const pack = rollingPacker(), merge = rollingMerger();
    const [a, b, c] = [exposure("a"), exposure("b"), exposure("c")];
    let view = merge(idleRolling(), pack({ ...idleRolling(), exposures: [a, b] }));
    const wire = pack({ exposures: [b, c], visits: 3 });
    expect(wire).toEqual({ exposures: [1, c], visits: 3 });
    view = merge(view, wire);
    expect(view).toMatchObject({ exposures: [b, c], visits: 3, phase: "idle" });
    expect(merge(view, pack({ visits: 4 })).exposures).toEqual([b, c]);
  });

  it("asks for a full value when it does not hold what the wire names", () => {
    expect(() => rollingMerger()(idleRolling(), { exposures: [0] })).toThrow();
  });
});
