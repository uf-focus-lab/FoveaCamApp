import { describe, expect, it } from "vitest";
import { formatAngle, formatDateTime, formatDepth, formatGain, formatRate, formatVolts } from "@lib/format";
import { medianMean, medianUpper } from "@lib/util/math";

describe("format", () => {
  it("volts use one decimal and never show negative zero", () => {
    expect(formatVolts(23)).toBe("23.0 V");
    expect(formatVolts(-1.26)).toBe("-1.3 V");
    expect(formatVolts(-0.04)).toBe("0.0 V");
  });

  it("dates sort as they read, in local time", () => {
    expect(formatDateTime(new Date(2026, 10, 21, 7, 5).getTime())).toBe("2026-11-21 07:05");
    expect([formatDateTime(null), formatDateTime("unknown")]).toEqual(["—", "unknown"]);
  });

  it("angles take radians and show two decimals of a degree", () => {
    expect(formatAngle(Math.PI / 180)).toBe("1.00°");
    expect(formatAngle(-0.01)).toBe("-0.57°");
    expect(formatAngle(-1e-6)).toBe("0.00°");
  });

  it("depth keeps three significant digits, in millimetres below one metre", () => {
    expect(formatDepth(0.4567)).toBe("457 mm");
    expect(formatDepth(0.0123)).toBe("12.3 mm");
    expect(formatDepth(0.9996)).toBe("1000 mm");
    expect(formatDepth(1.2345)).toBe("1.23 m");
    expect(formatDepth(12.5)).toBe("12.5 m");
    expect(formatDepth(0)).toBe("0 mm");
  });

  it("rates keep three significant digits", () => {
    expect(formatRate(60)).toBe("60.0 Hz");
    expect(formatRate(19.94)).toBe("19.9 Hz");
    expect(formatRate(1000.0271)).toBe("1000 Hz");
    expect(formatRate(0.5)).toBe("0.500 Hz");
  });

  it("gain uses one decimal", () => {
    expect(formatGain(3)).toBe("3.0 dB");
  });

  it("missing or non-finite values show a dash", () => {
    for (const f of [formatVolts, formatAngle, formatDepth, formatRate, formatGain]) {
      expect(f(null)).toBe("—");
      expect(f(undefined)).toBe("—");
      expect(f(NaN)).toBe("—");
    }
  });
});

describe("median rules", () => {
  it("medianUpper takes the upper middle value; medianMean averages the middle pair", () => {
    expect(medianUpper([4, 1, 3, 2])).toBe(3);
    expect(medianMean([4, 1, 3, 2])).toBe(2.5);
    expect(medianUpper([5, 1, 3])).toBe(3);
    expect(medianMean([5, 1, 3])).toBe(3);
    expect(medianUpper([])).toBe(0);
    expect(medianMean([])).toBe(0);
  });

  it("does not reorder the input", () => {
    const values = [3, 1, 2];
    medianUpper(values);
    medianMean(values);
    expect(values).toEqual([3, 1, 2]);
  });
});
