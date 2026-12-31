import { describe, expect, it } from "vitest";
import { reviewRows } from "@modules/calibrate-extrinsic/fit-review";

describe("extrinsic fit review", () => {
  it("puts the worst eye's residual first and marks what is beyond twice the RMS of its own eye", () => {
    const fit = { rmsL: 0.1, rmsR: 0.2, residuals: [{ L: 0.1, R: 0.1 }, { L: 0.25, R: 0.1 }, { L: 0.1, R: 0.3 }] };
    const rows = reviewRows(3, fit);
    expect(rows.map(({ index }) => index)).toEqual([2, 1, 0]);
    expect(rows.map(({ outlier }) => outlier)).toEqual([{ L: false, R: false }, { L: true, R: false }, { L: false, R: false }]);
  });

  it("keeps the order of capture without a fit", () => {
    const none = { L: null, R: null };
    expect(reviewRows(2, { rmsL: null, rmsR: null, residuals: [none, none] })).toEqual(reviewRows(2, null));
    expect(reviewRows(2, null).map(({ index, residual }) => [index, residual])).toEqual([[0, none], [1, none]]);
  });
});
