import { describe, expect, it } from "vitest";
import { niceTicks, normalizeDomain, sampleRuns, tickLabel } from "@src/ui/chart";

describe("UiChart scales", () => {
  it("ticks land on a 1, 2 or 5 grid inside the domain", () => {
    expect(niceTicks([0, 10], 5)).toEqual([0, 2, 4, 6, 8, 10]);
    expect(niceTicks([-25, 25], 5)).toEqual([-20, -10, 0, 10, 20]);
    expect(niceTicks([-25, 25], 4)).toEqual([-20, 0, 20]);
    expect(niceTicks([0.1, 0.35], 5)).toEqual([0.1, 0.15, 0.2, 0.25, 0.3, 0.35]);
    expect(niceTicks([10, 0], 2)).toEqual([0, 5, 10]);
  });

  it("an empty or constant domain still maps to finite coordinates", () => {
    expect(normalizeDomain([3, 3])).toEqual([2.5, 3.5]);
    expect(normalizeDomain([NaN, 1])).toEqual([0, 1]);
    expect(niceTicks([0, 0], 4)).toEqual([]);
  });

  it("labels never show negative zero or float noise", () => {
    expect(tickLabel(-0)).toBe("0");
    expect(tickLabel(0.1 + 0.2)).toBe("0.3");
  });

  it("splits at gaps and keeps isolated samples", () => {
    const runs = sampleRuns([[0, 1], [1, 2], [2, null], [3, 4], [4, NaN], [5, 6], [6, 7]]);
    expect(runs).toEqual([[[0, 1], [1, 2]], [[3, 4]], [[5, 6], [6, 7]]]);
  });
});
