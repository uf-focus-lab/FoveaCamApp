// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { visitFieldWidth } from "@modules/multi-fovea/visit-field";

const chars = (width: string) => Number(/calc\((\d+)ch/.exec(width)![1]);

describe("visit slider number field", () => {
  it("fits the widest value of the range with its unit", () => {
    expect(chars(visitFieldWidth(0, 20_000, 0, "µs"))).toBe("20000µs".length);
    expect(chars(visitFieldWidth(-12, 47.994, 1, "dB"))).toBe("-12.0dB".length);
    expect(chars(visitFieldWidth(0, 1, 2))).toBe("0.00".length);
  });

  it("is sized by the slider, not narrowed by the panels that use it", () => {
    for (const file of ["TourMonitors", "VisitInspector", "AutoSelectControls"]) {
      const source = readFileSync(new URL(`../modules/multi-fovea/${file}.vue`, import.meta.url), "utf8");
      expect(source).not.toMatch(/\.metric\)?\s*\{[^}]*grid-template-columns/);
    }
  });
});
