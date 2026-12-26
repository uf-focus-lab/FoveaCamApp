// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// spec: docs/spec/application/mirror-link.md#scan-limit
import { describe, expect, it } from "vitest";
import { scanLimit } from "@lib/scan-limit";

// Values from `motion-virtual scan-limits`.
const drawn = (validFraction: number, residualD: number, acceleration: number, slew: number, voltage: number, reach = 1) =>
  scanLimit({ validFraction, residualD, reach, limitUse: { acceleration, slew, voltage } });

describe("the limit a scan pays for", () => {
  it("is none at 1°, each eye's own at 1.5° and slew at 1.8°", () => {
    expect(drawn(.515, 2.6, .77, .67, .35)).toBeNull();
    expect(drawn(.38, 34, .85, .75, .45)).toBe("acceleration");
    expect(drawn(.208, 9, .89, .99, .56)).toBe("slew");
    expect(drawn(.252, 83.5, .91, .99, .54)).toBe("slew");
  });

  it("is named for a short window or a smaller scan alone, and never without a mirror model", () => {
    expect(drawn(.428, 2.6, .87, .82, .46)).toBe("acceleration");
    expect(drawn(.8, 1, .8, .7, .99, .9)).toBe("voltage");
    expect(drawn(.3, 0, 0, 0, 0)).toBeNull();
  });
});
