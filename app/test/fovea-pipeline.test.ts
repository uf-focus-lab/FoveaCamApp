import { describe, expect, it } from "vitest";
import { radians } from "@orchestrator/fovea-pipeline";

describe("fovea pipeline primitives", () => {
  it("converts degrees to radians", () => {
    expect(radians(180)).toBeCloseTo(Math.PI);
  });
});
