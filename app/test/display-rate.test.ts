import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { shallowRef } from "vue";
import { rateOf } from "@lib/util/frame-rate";

const frames = (hz: number) => Array.from({ length: 13 }, (_, i) => (i * 1000) / hz);

describe("rateOf", () => {
  it("reads the display's rate from its frame times", () => {
    expect(rateOf(frames(60))).toBe(60);
    expect(rateOf(frames(120))).toBe(120);
  });
  it("ignores long frames while the window opens", () => {
    let late = 0;
    expect(rateOf(frames(120).map((t, i) => t + (late += i % 3 ? 30 : 0)))).toBe(120);
  });
  it("takes a slower reading for a busy window, not a slow display", () => {
    expect(rateOf(frames(30))).toBe(60);
    expect(rateOf([])).toBeUndefined();
  });
});

const rate = shallowRef<number>();
vi.mock("@lib/surface/client", () => ({ surface: { rate, start: () => {} } }));

describe("useDisplayRate", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("is what the surface measures, and a guess only when nothing gets measured", async () => {
    const { useDisplayRate } = await import("@lib/orchestrator/display-rate");
    const hz = useDisplayRate();
    expect(hz.value).toBeUndefined();
    await vi.advanceTimersByTimeAsync(600);
    expect(hz.value).toBe(120);
    rate.value = 60;
    expect(hz.value).toBe(60);
  });
});
