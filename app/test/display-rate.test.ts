import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope } from "vue";
import { rateOf } from "@lib/orchestrator/display-rate";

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

describe("useDisplayRate", () => {
  let hz = 60;
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.stubGlobal("requestAnimationFrame", (tick: (at: number) => void) =>
      setTimeout(() => tick(performance.now()), 1000 / hz));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("follows the window from a busy start to a faster display", async () => {
    const { useDisplayRate } = await import("@lib/orchestrator/display-rate");
    const scope = effectScope();
    hz = 30;
    const rate = scope.run(useDisplayRate)!;
    expect(rate.value).toBeUndefined();
    await vi.advanceTimersByTimeAsync(600);
    expect(rate.value).toBe(60);
    hz = 125;
    await vi.advanceTimersByTimeAsync(6000);
    expect(rate.value).toBe(125);
    scope.stop();
    await vi.advanceTimersByTimeAsync(10000);
    expect(vi.getTimerCount()).toBe(0);
  });
});
