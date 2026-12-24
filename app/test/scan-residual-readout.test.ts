// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { describe, expect, it, vi } from "vitest";
import { createSSRApp, h } from "vue";
import { renderToString } from "vue/server-renderer";
import ResidualReadout from "@modules/mirror-link/ResidualReadout.vue";
import ScanPatternPane from "@modules/mirror-link/ScanPatternPane.vue";
import { DEFAULT_SCAN_PROFILE, type ScanTelemetry } from "@modules/mirror-link/contract";
import { eyeScanPlan, nominalScan, scanScope } from "@modules/mirror-link/scan-program";
import { reachText, ringingText, scanResidual, type ScanResidual } from "@modules/mirror-link/residual";

vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });

const FOCAL_PX = 30_000;
const residual = (px: number, reach = 1, focalPx: number | null = FOCAL_PX) =>
  scanResidual({ reach, departures: [{ rad: px / FOCAL_PX, d: px * 6 }], focalPx });
const render = (value: ScanResidual | null, props = {}) =>
  renderToString(createSSRApp({ render: () => h(ResidualReadout, { residual: value, ...props }) }));

/** The class of each number's wrapper and whether the warning glyph shows. */
async function marks(value: ScanResidual | null) {
  const html = await render(value);
  const classes = [...html.matchAll(/<span class="([^"]*)" title="(Largest|Amplitude)/g)].map(m => m[1]);
  return { ringing: classes[0] ?? "", amplitude: classes[1] ?? "", glyph: !/state-glyph[^"]*hidden/.test(html) };
}

describe("scan residual readout", () => {
  it("rounds the flown size down", () => {
    expect([1, .996, .92, .29].map(reachText)).toEqual(["100%", "99%", "92%", "29%"]);
  });

  it("reads ringing in pixels, in mdeg without a focal length", () => {
    expect(ringingText(residual(3.14))).toBe("3.1 px");
    expect(ringingText(residual(1234.5))).toBe("1235 px");
    expect(ringingText(residual(3, 1, null))).toBe("5.7 mdeg");
    expect(ringingText(scanResidual({ reach: 1, departures: [], focalPx: FOCAL_PX }))).toBe("—");
  });

  it("marks ringing for its tolerance and amplitude for its size, each alone", async () => {
    expect(await marks(residual(.5))).toEqual({ ringing: "", amplitude: "", glyph: false });
    expect(await marks(residual(.4, .996))).toEqual({ ringing: "", amplitude: "loose", glyph: true });
    expect(await marks(residual(.6))).toEqual({ ringing: "loose", amplitude: "", glyph: true });
    expect(await marks(residual(5.1))).toEqual({ ringing: "loose strong", amplitude: "", glyph: true });
    expect(await marks(null)).toEqual({ ringing: "", amplitude: "", glyph: false });
  });

  it("judges the largest departure in d, with or without a focal length", () => {
    const modelled = { rad: 1e-5, d: 2 }, spread = { rad: 2e-5, d: 4 };
    for (const focalPx of [FOCAL_PX, null]) {
      expect(scanResidual({ reach: 1, departures: [modelled], focalPx })).toMatchObject({ errorRad: 1e-5, settled: true });
      expect(scanResidual({ reach: 1, departures: [modelled, spread], focalPx })).toMatchObject({ errorRad: 2e-5, settled: false, clean: false });
    }
  });

  it("shows one pending glyph in the warning's place while an edit settles", async () => {
    const glyphs = (html: string) => [...html.matchAll(/state-glyph ?([^"]*)"/g)].map(m => m[1]);
    for (const value of [residual(.5), residual(5.1, .9)]) {
      const html = await render(value, { settling: true });
      expect(glyphs(html)).toEqual([expect.stringContaining("pending")]);
      expect(html).toContain("Settling · Ringing");
    }
    expect(glyphs(await render(null, { settling: true }))).toEqual([expect.stringContaining("hidden")]);
  });

  it("says when the error counts the calibration's spread", async () => {
    expect(await render(residual(.4), { spread: true })).toContain("ringing and calibration spread included");
    expect(await render(residual(.4))).toContain("window, ringing included");
  });

  it("leaves amplitude out for a visit without a scan", async () => {
    expect(await render(residual(.4), { amplitude: false })).not.toContain("Amplitude flown");
  });
});

describe("scan span", () => {
  const span = (value: number | null) => ({ ...residual(.4), span: value });
  it("reads the exposed part without judging it, and a dash where it is not known", async () => {
    const html = await render(span(.527), { span: true });
    expect(html).toContain("52%");
    expect(html).toMatch(/<span title="Exposed part of the sweep asked"/);
    expect(await marks(span(.527))).toMatchObject({ glyph: false });
    expect(await render(span(null), { span: true })).toMatch(/Span <b[^>]*>—</);
    expect(await render(span(.5))).not.toContain("Exposed part");
  });
});

describe("scan pattern pane", () => {
  const state = { ...DEFAULT_SCAN_PROFILE, scan_mode: "ellipse" as const };
  const pane = (props: object) => renderToString(createSSRApp({ render: () =>
    h(ScanPatternPane, { state, scope: scanScope(nominalScan(eyeScanPlan(state)), false), ...props }) }));

  it("reads the running scan while an edit or a refusal leaves the scope unplanned", async () => {
    const flying = { valid_fraction: .5, residual: residual(.4, .92) } as ScanTelemetry;
    const html = await pane({ flying, refused: { fault: "Range", keys: ["scan_amp"] } });
    for (const text of ["50%", "0.4 px", "92%"]) expect(html).toContain(text);
    expect(html).toMatch(/state-glyph fault refusal"/);
  });

  it("reads nothing while idle", async () => {
    const html = await pane({});
    expect(html.match(/<b[^>]*>—<\/b>/g)).toHaveLength(4);
    expect(html).toMatch(/state-glyph fault refusal hidden"/);
  });
});
