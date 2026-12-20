import { describe, expect, it } from "vitest";
import { createSSRApp, h, type Component } from "vue";
import { renderToString } from "vue/server-renderer";
import ResonanceStrip, { resonanceSpan, type ResonanceRow } from "../modules/calibrate-dynamics/ResonanceStrip.vue";
import KeepReplace from "../modules/calibrate-dynamics/KeepReplace.vue";
import ResponsePlot from "../modules/calibrate-dynamics/ResponsePlot.vue";

const render = (component: Component, props: Record<string, unknown>) =>
  renderToString(createSSRApp({ render: () => h(component, props) }));

const row = (over: Partial<ResonanceRow>): ResonanceRow => ({ name: "L X", color: "var(--role-l)", fit: null, stored: null,
  verdict: null, provisional: false, ...over });

describe("resonanceSpan", () => {
  it("zooms on narrow intervals to stored ± max(3 half-widths, 3 %)", () => {
    const span = resonanceSpan([row({ fit: { lo: 316.7, value: 317, hi: 317.3 }, stored: 320 }),
      row({ fit: { lo: 327.7, value: 328, hi: 328.3 }, stored: 329 })]);
    expect(span.from).toBeCloseTo(316.7 - 0.03 * 320, 6);
    expect(span.end).toBeCloseTo(329 + 0.03 * 329, 6);
  });

  it("pads by three widest half-intervals when that exceeds 3 %", () => {
    const span = resonanceSpan([row({ fit: { lo: 290, value: 310, hi: 330 }, stored: 310 })]);
    expect(span.from).toBeCloseTo(290 - 60, 6);
    expect(span.end).toBeCloseTo(330 + 60, 6);
  });

  it("keeps the wide span from zero when an interval is wide", () => {
    const span = resonanceSpan([row({ fit: { lo: 150, value: 300, hi: 700 }, stored: 320 })]);
    expect(span.from).toBe(0);
    expect(span.end).toBeGreaterThanOrEqual(640);
  });
});

describe("ResonanceStrip", () => {
  const conflict = { fit: { lo: 316.7, value: 317, hi: 317.3 }, stored: 320, verdict: "conflicts" as const };

  it("draws an unanswered conflict as a decision, never a failure", async () => {
    const html = await render(ResonanceStrip, { rows: [row(conflict)], measuredEnd: 176 });
    expect(html).toMatch(/class="(decide row|row decide)"/);
    // Its cause reads in place of a glyph: the fit's gap from ◇, joined to it by a line.
    expect(html).toContain(">⇄ −3.0<");
    expect(html).toContain('class="gap"');
    expect(html).not.toContain("state-glyph fault");
    expect(html).toContain('class="confirm"');
    expect(html).not.toContain('class="measured"');
  });

  it("shows the answer once chosen", async () => {
    const kept = await render(ResonanceStrip, { rows: [row({ ...conflict, choice: "keep" })], measuredEnd: 176 });
    expect(kept).not.toMatch(/class="(decide row|row decide)"/);
    expect(kept).toContain(">◇<");
    const replaced = await render(ResonanceStrip, { rows: [row({ ...conflict, choice: "replace" })], measuredEnd: 176 });
    expect(replaced).toContain(">→<");
  });

  it("keeps the highest-measured line on a wide span", async () => {
    const html = await render(ResonanceStrip, { rows: [row({ fit: { lo: 150, value: 300, hi: 700 }, stored: 320,
      verdict: "unconfirmed" })], measuredEnd: 176 });
    expect(html).toContain('class="measured"');
  });
});

describe("KeepReplace", () => {
  const OPEN = /class="[^"]*\bopen\b[^"]*keep-replace|class="[^"]*keep-replace[^"]*\bopen\b/;
  const dom = globalThis as { HTMLButtonElement?: unknown; addEventListener?: unknown; removeEventListener?: unknown };
  dom.HTMLButtonElement ??= class {};
  dom.addEventListener ??= () => {};
  dom.removeEventListener ??= () => {};
  it("outlines an open choice and marks the chosen segment with its result", async () => {
    expect(await render(KeepReplace, { choice: null, action: "Replace?" })).toMatch(OPEN);
    const kept = await render(KeepReplace, { choice: "keep", action: "Replace?" });
    expect(kept).not.toMatch(OPEN);
    expect(kept).toContain("◇ Keep");
    expect(await render(KeepReplace, { choice: "replace", action: "Replace?" })).toContain("→ Replace");
  });
});

describe("ResponsePlot", () => {
  it("draws hollow series last, open and dashed, so a coinciding filled series still shows", async () => {
    const dots = [{ x: 10, y: 1 }];
    const html = await render(ResponsePlot, { title: "t", end: 176, series: [
      { name: "L X", color: "var(--role-l)", dots, line: [] },
      { name: "R X", color: "var(--role-r)", dots, line: [], hollow: true }] });
    expect(html.indexOf("L X")).toBeLessThan(html.indexOf("R X"));
    expect(html).toContain(">50<");
  });
});
