import { describe, expect, it } from "vitest";
import { rateOf } from "@lib/orchestrator/display-rate";

describe("rateOf", () => {
  const frames = (hz: number) => Array.from({ length: 13 }, (_, i) => (i * 1000) / hz);
  it("reads the display's rate from its frame times", () => {
    expect(rateOf(frames(60))).toBe(60);
    expect(rateOf(frames(120))).toBe(120);
  });
  it("ignores a long frame while the window opens", () => {
    const at = frames(120).map((t, i) => (i > 2 ? t + 90 : t));
    expect(rateOf(at)).toBe(120);
  });
  it("never asks for a slideshow, and assumes a fast display when it cannot tell", () => {
    expect(rateOf(frames(5))).toBe(30);
    expect(rateOf([])).toBe(120);
  });
});
