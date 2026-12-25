// The calibration target's page: the pixels it draws, what it says about its display,
// how it is served, and the readout the TeleCanvas window makes of it.

import { afterEach, describe, expect, it } from "vitest";
import { createSSRApp, h } from "vue";
import { renderToString } from "vue/server-renderer";
import { displayFaults, layoutName, NOTHING_ENTERED, panelPitch, TARGET_PATH, type MeasuredDisplay } from "@lib/target-display";
import { DEFAULT_DISPLAY, frameBit, layoutTarget } from "@lib/target-pattern";
import { rasterTarget } from "@lib/target-raster";
import { STATES } from "@src/components/telecanvas/preview/states";
import TargetReadout from "@src/components/telecanvas/TargetReadout.vue";
import { targetKey, targetPeer, targetReadout, targetUrls } from "@src/components/telecanvas/target-readout";
import { UtilityHttpServer } from "../electron/utility-http";
import { bundleTargetPage } from "../scripts/target-page.mjs";

const spec = { ...DEFAULT_DISPLAY, scale: "display" as const, distanceMm: 1500, revision: 1 };

describe("rasterTarget", () => {
  const layout = layoutTarget(spec), image = rasterTarget(layout, 200);
  const at = (u: number, v: number) => image[v * layout.width + u]!;

  it("draws round dots centered between pixels, their edges by coverage", () => {
    const { u, v } = layout.dots[100]!, n = Math.ceil(layout.dot / 2);
    let sum = 0;
    for (let y = -n; y < n; y++)
      for (let x = -n; x < n; x++) {
        sum += at(u + x, v + y) / 200;
        expect(at(u + x, v + y)).toBe(at(u - 1 - x, v + y));
        expect(at(u + x, v + y)).toBe(at(u + y, v + x));
      }
    expect(sum).toBeCloseTo(Math.PI * (layout.dot / 2) ** 2, 0);
    expect([at(u, v), at(u - n - 1, v)]).toEqual([200, 0]);
  });

  it("puts every marker module on whole pixels, full or black", () => {
    const { module } = layout;
    for (const { id, u, v } of layout.markers)
      for (let row = 0; row < 8; row++)
        for (let column = 0; column < 8; column++) {
          const left = u + (column - 4) * module, top = v + (row - 4) * module, value = frameBit(id, row, column) ? 200 : 0;
          for (const [x, y] of [[0, 0], [module - 1, 0], [0, module - 1], [module - 1, module - 1]] as const) expect(at(left + x, top + y)).toBe(value);
        }
  });

  it("is black at level 0", () => expect(rasterTarget(layout, 0).every(p => p === 0)).toBe(true));
});

const PANEL: MeasuredDisplay = { width: 3840, height: 2160, panelWidth: 3840, panelHeight: 2160, devicePixelRatio: 1, fullscreen: true, exact: true };

describe("what the page says of its display", () => {
  it("takes the pitch from a typed size, and says so; else the baseline sets the scale", () => {
    expect(panelPitch(PANEL, { size: 27, unit: "in", nativeWidth: null })).toEqual({ pitchMm: DEFAULT_DISPLAY.pitchMm, scale: "display" });
    expect(panelPitch(PANEL, { size: 597.6, unit: "mm", nativeWidth: null })).toEqual({ pitchMm: 597.6 / 3840, scale: "display" });
    expect(panelPitch(PANEL, NOTHING_ENTERED)).toEqual({ pitchMm: DEFAULT_DISPLAY.pitchMm, scale: "baseline" });
  });

  it("names a scaled picture and an uncovered panel", () => {
    expect(displayFaults(spec, PANEL, NOTHING_ENTERED)).toEqual([]);
    expect(displayFaults(spec, { ...PANEL, panelWidth: 5120 }, { ...NOTHING_ENTERED, nativeWidth: 3840 })).toEqual(["scaled"]);
    expect(displayFaults(spec, { ...PANEL, exact: false, fullscreen: false }, NOTHING_ENTERED)).toEqual(["scaled", "not_fullscreen"]);
    expect(displayFaults({ ...spec, width: 400, height: 300 }, PANEL, NOTHING_ENTERED)).toEqual(["panel_small"]);
  });

  it("gives one geometry one name, whatever its revision", () => {
    const name = (over: object) => layoutName(layoutTarget({ ...spec, ...over }));
    expect(name({ revision: 9 })).toBe(name({}));
    expect(name({ distanceMm: 3000 })).not.toBe(name({}));
  });
});

describe("the page on the connector's listener", () => {
  let server: UtilityHttpServer | null = null;
  afterEach(() => server?.stop());
  const listen = async (page?: () => Promise<string>) => {
    server = new UtilityHttpServer({ apps: () => [], instances: () => [], request: async () => null } as never, page);
    await server.listen({ port: 0, lan: false });
    return (path: string) => fetch(`http://127.0.0.1:${server!.binding!.port}${path}`);
  };

  it("is one self-contained file", async () => {
    const { html } = await bundleTargetPage();
    const response = await (await listen(async () => html))(TARGET_PATH);
    expect([response.status, response.headers.get("content-type")]).toEqual([200, "text/html; charset=utf-8"]);
    expect(await response.text()).toBe(html);
    expect(html).toContain("devicePixelContentBoxSize");
    expect(html).not.toMatch(/<script[^>]+src=|<link|import\(/);
  });

  it("answers 404 without a page and 500 when it cannot be read", async () => {
    expect((await (await listen())(TARGET_PATH)).status).toBe(404);
    await server!.stop();
    expect((await (await listen(async () => { throw new Error("gone"); }))(TARGET_PATH)).status).toBe(500);
  });
});

describe("the readout", () => {
  const of = (name: string) => targetReadout({ connected: !!targetPeer(STATES[name]!.connector), ...STATES[name]! });

  it("tells degraded from stopped, and an entered pitch from the baseline", () => {
    expect(Object.fromEntries(Object.keys(STATES).map(name => [name, of(name).state]))).toEqual({
      "Connector off": "idle", "Port taken": "idle", "No display": "idle", "Asking": "pending", "Shown, panel size typed": "ok",
      "Shown, scale from the baseline": "ok", "System scaling": "warning", "In a window": "warning", "Window too small": "fault", "No answer": "fault",
    });
    expect(of("Shown, panel size typed").cells.map(c => c.text)).toEqual(["3840×2160", "×1", "0.1557 mm", "r2", "100%"]);
    expect(of("Shown, scale from the baseline").cells[2]!.text).toBe("baseline");
    expect(of("System scaling").code).toBe("scaled");
  });

  it("offers the address another display can reach first", () => {
    expect(targetUrls(STATES["Asking"]!.connector)).toEqual(["http://192.168.1.20:17420/target", "http://127.0.0.1:17420/target"]);
  });

  it("asks again when the page says something new or reconnects", () => {
    const peer = (connectedAt: number, description: string) =>
      ({ name: "target", kind: "display", address: "", connectedAt, commands: [{ name: "describe", description, unavailable: null, runnable: true }] });
    expect(new Set([targetKey(null), targetKey(peer(1, "drawing 1")), targetKey(peer(1, "drawing 2")), targetKey(peer(2, "drawing 2"))]).size).toBe(4);
  });

  it("keeps the same readings in every state", async () => {
    const shapes = new Set<number | undefined>();
    for (const state of Object.values(STATES)) {
      const html = await renderToString(createSSRApp({ render: () => h(TargetReadout, state) }));
      shapes.add(html.match(/class="[^"]*\b(size|ratio|pitch|revision|level|code)/g)?.length);
    }
    expect([...shapes]).toEqual([6]);
  });
});
