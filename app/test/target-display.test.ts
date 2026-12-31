// The calibration target on a TeleCanvas display: which frames may be used, and what the settings show of it.

import { describe, expect, it } from "vitest";
import { createSSRApp, h } from "vue";
import { renderToString } from "vue/server-renderer";
import { drawTarget, firstTargetFrameNs, PANEL_DELAY_MS, targetSpec, wideFrameFault, type ShownTarget } from "@lib/target-display";
import { cornerMarkerId, displayPitch } from "@lib/target-pattern";
import { svgPixel } from "@lib/telecanvas-peer";
import CanvasReadout from "@src/components/telecanvas/CanvasReadout.vue";
import { codeTitle, codeWords, displayRow, drawingRow, panelRow, targetRow } from "@src/components/telecanvas/canvas-readout";
import { STATES, viewer } from "@src/components/telecanvas/preview/states";

const request = { distanceMm: 1500, revision: 3, level: 1 };

describe("the drawing", () => {
  it("has one unit of the layout on one device pixel, whatever the browser's guess of a millimetre", () => {
    for (const v of [viewer(), viewer({ calibrated: false, method: "none", pxPerMm: 96 / 25.4 })]) {
      const drawn = drawTarget(v, null, request);
      expect(drawn.fault).toBeNull();
      expect("svg" in drawn && drawn.svg).toContain(`scale(${svgPixel(v)}) translate(-1920 -1080)`);
    }
    expect(targetSpec(viewer({ calibrated: false }), request)).toMatchObject({ scale: "baseline", pitchMm: displayPitch(3840, 2160, 27) });
  });
});

describe("pixel alignment", () => {
  const warnings = (more: Parameters<typeof viewer>[0], panel: { w: number; h: number } | null) => {
    const drawn = drawTarget(viewer(more), panel, request);
    return drawn.fault ?? drawn.warnings;
  };
  const uhd = { w: 3840, h: 2160 };

  it("is claimed only of a full-screen page that draws the panel's own pixels, on the operator's word", () => {
    expect(warnings({}, uhd)).toEqual([]);
    expect(warnings({}, null)).toEqual(["panel_unset"]);
    expect(warnings({ px: { w: 4096, h: 2304 }, css: { w: 2048, h: 1152 } }, uhd)).toEqual(["display_scaled"]);
    expect(warnings({ css: { w: 1707, h: 960 }, dpr: 1.5 }, uhd)).toEqual(["display_scaled"]);
    expect(warnings({ fullscreen: false, calibrated: false }, uhd)).toEqual(["uncalibrated", "not_fullscreen"]);
  });
});

describe("a capture", () => {
  it("starts a panel delay after the display confirmed", () => expect(firstTargetFrameNs(5n)).toBe(5n + BigInt(PANEL_DELAY_MS) * 1_000_000n));

  it("refuses a wide frame that shows another revision, or no corner to tell it", () => {
    const shown = { spec: targetSpec(viewer(), request) } as ShownTarget;
    expect(wideFrameFault(shown, [4, cornerMarkerId(3, 0), cornerMarkerId(3, 2)])).toBeNull();
    expect(wideFrameFault(shown, [cornerMarkerId(3, 0), cornerMarkerId(2, 1)])).toBe("wrong_revision");
    expect(wideFrameFault(shown, [4, 5])).toBe("no_corner_marker");
  });
});

describe("the readout", () => {
  const rows = (name: string) => {
    const state = STATES[name]!;
    return [displayRow(state), panelRow(state), drawingRow(state), targetRow(state)].map(({ state, code }) => `${state} ${code}`.trim());
  };

  it("tells degraded from stopped in every state", () => {
    expect(Object.fromEntries(Object.keys(STATES).map(name => [name, rows(name)]))).toMatchInlineSnapshot(`
      {
        "Bad address": [
          "fault bad_address",
          "idle",
          "idle",
          "idle no_display",
        ],
        "Connected, calibrated": [
          "ok",
          "ok",
          "ok",
          "idle",
        ],
        "Connected, hidden": [
          "warning hidden",
          "idle",
          "warning not_presented",
          "idle not_presented",
        ],
        "Connected, no viewer": [
          "warning no_viewer",
          "idle",
          "warning no_viewer",
          "idle no_viewer",
        ],
        "Connecting, size read by GET": [
          "pending connecting",
          "ok",
          "warning unconfirmed",
          "idle no_display",
        ],
        "Connector cannot listen": [
          "warning EADDRINUSE",
          "idle",
          "warning unconfirmed",
          "idle no_display",
        ],
        "Connector off, server gets PUT": [
          "warning connector_off",
          "idle",
          "warning unconfirmed",
          "idle no_display",
        ],
        "Covered and not calibrated": [
          "warning covered",
          "ok",
          "ok",
          "idle",
        ],
        "Covered by the page's controls": [
          "warning covered",
          "ok",
          "ok",
          "fault display_covered",
        ],
        "Covered, no target": [
          "warning covered",
          "ok",
          "ok",
          "idle",
        ],
        "Display does not answer": [
          "fault no_ack",
          "ok",
          "fault timeout",
          "idle",
        ],
        "In a window, no target": [
          "ok",
          "warning windowed",
          "ok",
          "idle",
        ],
        "No server": [
          "idle off",
          "idle",
          "idle",
          "idle no_display",
        ],
        "Not calibrated": [
          "warning uncalibrated",
          "ok",
          "ok",
          "idle",
        ],
        "Older server, PUT only": [
          "warning not_a_connector",
          "idle",
          "warning unconfirmed",
          "idle no_display",
        ],
        "Page, connected": [
          "ok",
          "ok",
          "ok",
          "idle",
        ],
        "Page, connector cannot listen": [
          "fault EADDRINUSE",
          "idle",
          "idle",
          "idle no_display",
        ],
        "Page, connector off": [
          "fault connector_off",
          "idle",
          "idle",
          "idle no_display",
        ],
        "Page, waiting": [
          "idle waiting",
          "idle",
          "idle",
          "idle no_display",
        ],
        "Panel not set": [
          "ok",
          "warning panel_unset",
          "ok",
          "idle",
        ],
        "Rescaled by the system": [
          "ok",
          "warning display_scaled",
          "ok",
          "idle",
        ],
        "Server down": [
          "warning unreachable",
          "idle",
          "fault put_failed",
          "idle no_display",
        ],
        "Showing the target": [
          "ok",
          "ok",
          "ok",
          "idle",
        ],
        "Target in a window": [
          "ok",
          "warning windowed",
          "ok",
          "warning windowed",
        ],
        "Target refused": [
          "ok",
          "ok",
          "ok",
          "fault panel_small",
        ],
        "Target replaced": [
          "ok",
          "ok",
          "ok",
          "fault target_changed",
        ],
        "Target rescaled": [
          "ok",
          "warning display_scaled",
          "ok",
          "warning display_scaled",
        ],
        "Target shown": [
          "ok",
          "ok",
          "ok",
          "ok",
        ],
        "Target, baseline scale": [
          "warning uncalibrated",
          "ok",
          "ok",
          "warning uncalibrated",
        ],
        "This app's server": [
          "idle put_only",
          "idle",
          "idle unconfirmed",
          "idle no_display",
        ],
        "This app's server, port taken": [
          "idle put_only",
          "idle",
          "fault put_failed",
          "idle no_display",
        ],
        "Unlisted panel, named display": [
          "ok",
          "ok",
          "ok",
          "idle",
        ],
        "Unreachable, not calibrated": [
          "warning unreachable",
          "ok",
          "warning unconfirmed",
          "idle no_display",
        ],
      }
    `);
  });

  it("names every remaining condition in the tooltip", () => {
    expect(displayRow(STATES["Covered and not calibrated"]!).title).toMatch(/controls lie over[^]*Millimetres are a guess/);
    expect(displayRow(STATES["Unreachable, not calibrated"]!).title).toMatch(/ETIMEDOUT[^]*Millimetres are a guess/);
  });

  it("keeps the same readings in every state", async () => {
    const shapes = new Set<number | undefined>();
    for (const state of Object.values(STATES)) {
      const html = await renderToString(createSSRApp({ render: () => h(CanvasReadout, state) }));
      shapes.add(html.match(/class="[^"]*\bcell\b/g)?.length);
    }
    expect([...shapes]).toEqual([9]);
  });

  it("reads a code in words, and in the title too where the words are others", () => {
    expect(["no_display", "EADDRINUSE", ""].map(codeWords)).toEqual(["no display", "port in use", ""]);
    expect(codeTitle("no_display", "Needs a display")).toBe("Needs a display");
    expect(codeTitle("EADDRINUSE", "Taken")).toBe("Taken\nEADDRINUSE");
    expect(codeTitle("", "All well")).toBe("All well");
  });
});
