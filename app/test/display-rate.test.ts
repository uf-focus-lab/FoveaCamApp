import { describe, expect, it, vi } from "vitest";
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

it("states only a measured rate, and whether the window can be seen", async () => {
  const page = Object.assign(new EventTarget(), { hidden: true });
  vi.stubGlobal("document", page);
  const { pageShown, useDisplayRate } = await import("@lib/orchestrator/display-rate");
  const hz = useDisplayRate();
  expect(hz.value).toBeUndefined();
  rate.value = 60;
  expect(hz.value).toBe(60);
  expect(pageShown.value).toBe(false);
  page.hidden = false;
  page.dispatchEvent(new Event("visibilitychange"));
  expect(pageShown.value).toBe(true);
  vi.unstubAllGlobals();
});
