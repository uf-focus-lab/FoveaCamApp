// The one writer of the TeleCanvas display, against a display that keeps the peer contract.

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agentContracts } from "@lib/agent/contracts";
import { DEFAULT_CONNECTOR_CONFIG } from "@lib/connector/types";
import { targetVoid, type ShownTarget } from "@lib/target-display";
import type { KnownDisplay } from "@lib/telecanvas-peer";
import { viewer } from "@src/components/telecanvas/preview/states";
import { ConnectorHub } from "../electron/connector-hub";
import { TeleCanvasDisplay } from "../electron/telecanvas-display";
import { FakeTeleCanvas } from "./helpers/fake-telecanvas";

const stops: (() => unknown)[] = [];
beforeAll(() => { agentContracts(); });
afterEach(async () => { for (const stop of stops.splice(0)) await stop(); });

async function setUp({ legacy = false, dial = !legacy, watchable = false } = {}) {
  const tv = new FakeTeleCanvas(legacy, watchable), port = await tv.listen(), hub = new ConnectorHub(), displays = new Map<string, KnownDisplay>();
  const request = async (url: string, init: RequestInit) => { const r = await fetch(url, init); if (!r.ok) throw new Error(`HTTP ${r.status}`); return r; };
  const display = new TeleCanvasDisplay({
    dispatcher: hub.dispatcher, onChange: () => {}, known: key => displays.get(key), remember: (key, value) => { displays.set(key, value); },
    put: async (url, body) => { await request(url, { method: "PUT", body }); }, getJson: async url => (await request(url, {})).json(),
  });
  hub.onList(changed => display.onList(changed));
  hub.setListener({ ...DEFAULT_CONNECTOR_CONFIG, enabled: true }, { host: "127.0.0.1", port: 1, lan: false } as never, null);
  stops.push(() => { display.dispose(); hub.setListener(DEFAULT_CONNECTOR_CONFIG, null, null); return tv.stop(); });
  const connect = async () => {
    hub.dialTeleCanvas(`ws://127.0.0.1:${port}/connect`);
    await vi.waitFor(async () => expect((await display.status()).connected).toBe(true));
  };
  if (dial) await connect();
  const invoke = <T>(command: string, args: unknown = null) => hub.dispatcher.invoke("user", command, args) as Promise<T>;
  return { tv, hub, display, displays, connect, invoke, url: `http://127.0.0.1:${port}/`, delivered: async () => (await display.status()).delivery };
}

describe("the canvas", () => {
  it("goes through show, and the newest one wins with one on its way at a time", async () => {
    const { tv, display, hub, delivered } = await setUp();
    tv.holding = true;
    display.push(1, "a");
    await vi.waitFor(() => expect(tv.drawn).toEqual(["a"]));
    for (const svg of ["b", "c", "d"]) display.push(1, svg);
    tv.holding = false;
    tv.confirm();
    await vi.waitFor(() => expect(tv.drawn).toEqual(["a", "d"]));
    await vi.waitFor(async () => expect(await delivered()).toEqual({ route: "show", revision: 2, ms: 12, fault: null }));
    expect(tv.puts).toEqual([]);
    expect(hub.log.all().map(o => o.command)).toEqual(["connector:dial"]);
  });

  it("counts a drawing that another client replaced as sent", async () => {
    const { tv, display, delivered } = await setUp();
    tv.holding = true;
    display.push(1, "a");
    await vi.waitFor(() => expect(tv.drawn).toEqual(["a"]));
    tv.draw("from devtools");
    await vi.waitFor(async () => expect(await delivered()).toMatchObject({ route: "show", revision: null, fault: null }));
    expect(tv.drawn).toEqual(["a", "from devtools"]);
  });

  it("waits for a page to open, and names why", async () => {
    const { tv, display, delivered } = await setUp();
    tv.viewers = [];
    display.push(1, "a");
    await vi.waitFor(async () => expect((await delivered())?.fault?.code).toBe("no_viewer"));
    tv.viewers = [viewer()];
    await vi.waitFor(() => expect(tv.drawn).toEqual(["a"]), 4000);
  });

  it("is PUT while no peer is connected, and shown again once one is", async () => {
    const { tv, display, url, connect, delivered } = await setUp({ dial: false });
    display.push(1, "a");
    display.setPutUrl(url);
    await vi.waitFor(async () => expect(await delivered()).toMatchObject({ route: "put", revision: null, fault: null }));
    expect(await display.status()).toMatchObject({ connected: false, display: { primary: "v1" } });
    await connect();
    await vi.waitFor(async () => expect(await delivered()).toMatchObject({ route: "show", fault: null }));
    expect([tv.puts, tv.drawn]).toEqual([["a"], ["a", "a"]]);
  });

  it("is PUT to a server without a connector, whose size stays unknown", async () => {
    const { tv, display, url } = await setUp({ legacy: true });
    display.setPutUrl(url);
    display.push(1, "a");
    await vi.waitFor(() => expect(tv.puts).toEqual(["a"]));
    expect(await display.status()).toMatchObject({ connected: false, display: null, displayFault: null });
  });

  it("names a failed PUT and tries no more until something changes", async () => {
    const { tv, display, url, delivered } = await setUp({ legacy: true });
    await tv.stop();
    display.setPutUrl(url);
    display.push(1, "a");
    await vi.waitFor(async () => expect((await delivered())?.fault?.code).toBe("put_failed"));
    stops.splice(0, 1, () => display.dispose());
  });

  it("is not sent for a window that closed", async () => {
    const { tv, display, url } = await setUp({ dial: false });
    display.push(1, "a");
    display.forget(1);
    display.setPutUrl(url);
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(tv.puts).toEqual([]);
  });
});

describe("a known display", () => {
  const lost = { calibrated: false, method: "none", pxPerMm: 96 / 25.4 };

  it("gets its scale back when its page has forgotten it, once per page", async () => {
    const { tv, display, displays, hub } = await setUp();
    expect(displays.get("3840x2160@2")).toEqual({ widthMm: expect.closeTo(597.73, 6) });
    tv.viewers = [viewer({ ...lost, id: "v2" })];
    expect((await display.status()).display!.viewers).toMatchObject([{ calibrated: true, method: "client", pxPerMm: expect.closeTo(1920 / 597.73, 9) }]);
    tv.viewers = [viewer({ ...lost, id: "v2" })];
    expect((await display.status()).display!.viewers).toMatchObject([{ calibrated: false }]);
    expect(hub.log.all().filter(o => o.command === "telecanvas.calibration")).toHaveLength(1);
  });

  it("gets it back as soon as the canvas reaches a new page", async () => {
    const { tv, display } = await setUp();
    tv.viewers = [viewer({ ...lost, id: "v2" })];
    display.push(1, "a");
    await vi.waitFor(() => expect(tv.viewers[0]!.method).toBe("client"));
  });

  it("is recognized by its identity in another display mode, and gets the scale that fits it", async () => {
    const { tv, display, displays } = await setUp(), identity = { id: "dell", name: "U2723QE" };
    tv.viewers = [viewer({ display: identity })];
    await display.status();
    expect(displays.get("display dell")).toEqual({ widthMm: expect.closeTo(597.73, 6) });
    tv.viewers = [viewer({ ...lost, id: "v2", display: identity, px: { w: 4096, h: 2304 }, css: { w: 2048, h: 1152 } })];
    expect((await display.status()).display!.viewers[0]!.pxPerMm).toBeCloseTo(2048 / 597.73, 9);
  });

  it("is recognized only full screen, and keeps the panel the operator set", async () => {
    const { tv, display, displays, invoke } = await setUp();
    tv.viewers = [viewer({ ...lost, id: "v2", fullscreen: false })];
    expect((await display.status()).display!.viewers[0]!.calibrated).toBe(false);
    tv.viewers = [viewer()];
    await display.status();
    display.setPanel({ w: 3840, h: 2160 });
    expect(await display.status()).toMatchObject({ panel: { w: 3840, h: 2160 } });
    expect(displays.get("3840x2160@2")).toEqual({ widthMm: expect.closeTo(597.73, 6), panel: { w: 3840, h: 2160 } });
    expect(await invoke("target.show")).toMatchObject({ warnings: [] });
  });
});

describe("a display that can be watched", () => {
  it("is not polled, and a cover that comes and goes between two looks voids the target", async () => {
    const { tv, display, invoke } = await setUp({ watchable: true });
    await invoke("target.show");
    const asked = () => tv.calls.filter(c => c === "describe").length, before = asked();
    for (const overlay of [true, false]) { tv.viewers = [viewer({ overlay })]; tv.changed(); }
    await vi.waitFor(async () => expect(await display.status()).toMatchObject({ targetFault: "display_covered" }));
    expect(asked()).toBe(before);
    expect(await invoke("target.describe")).toMatchObject({ fault: "display_covered" });
  });

  it("does not void the target by its own drawing, nor by the scale it takes back", async () => {
    const { tv, displays, invoke, display } = await setUp({ watchable: true });
    displays.set("3840x2160@2", { widthMm: 597.73 });
    tv.viewers = [viewer({ calibrated: false, method: "none", pxPerMm: 96 / 25.4, id: "v2" })];
    tv.changed();
    expect(await invoke("target.show")).toMatchObject({ method: "client", spec: { scale: "display" } });
    expect(await invoke("target.describe")).toMatchObject({ fault: null });
    expect(await display.status()).toMatchObject({ targetFault: null, targetRefusal: null });
  });

  it("is watched once per connection, and again after it reconnects", async () => {
    const { tv } = await setUp({ watchable: true });
    const watches = () => tv.calls.filter(c => c === "watch").length;
    await vi.waitFor(() => expect(watches()).toBe(1));
    tv.hangUp();
    await vi.waitFor(() => expect(watches()).toBe(2), 4000);
  });
});

describe("the calibration target", () => {
  it("is drawn for the display's own geometry, holds it, and gives it back", async () => {
    const { tv, display, hub, invoke } = await setUp();
    display.push(1, "a");
    await vi.waitFor(() => expect(tv.drawn).toEqual(["a"]));
    const shown = await invoke<ShownTarget>("target.show");
    expect(shown).toMatchObject({ spec: { width: 3840, height: 2160, scale: "display", distanceMm: 1500, revision: 0 }, method: "ruler", drawing: 2, ms: 12, warnings: ["panel_unset"] });
    expect(shown.spec.pitchMm).toBeCloseTo(597.73 / 3840, 9);
    display.push(1, "b");
    expect(await invoke("target.describe")).toMatchObject({ target: { drawing: 2 }, fault: null });
    expect(tv.drawn).toHaveLength(2);
    await invoke("target.clear");
    await vi.waitFor(() => expect(tv.drawn.at(-1)).toBe("b"));
    expect(await display.status()).toMatchObject({ target: null });
    expect(hub.log.all().filter(o => o.who === "target").map(o => o.command)).toEqual(["telecanvas.show"]);
  });

  it("is shown while the settings keep reading the display", async () => {
    const { display, invoke } = await setUp();
    const reads = Array.from({ length: 5 }, () => display.status());
    await expect(invoke("target.show")).resolves.toMatchObject({ drawing: 1 });
    for (const read of reads) expect(await read).toMatchObject({ displayFault: null });
  });

  it("takes the next revision each time, and any that is asked for", async () => {
    const { invoke } = await setUp();
    const revisions = [];
    for (const args of [null, { revision: 14 }, null, null]) revisions.push((await invoke<ShownTarget>("target.show", args)).spec.revision);
    expect(revisions).toEqual([0, 14, 15, 0]);
    for (const args of [{ revision: 16 }, { revision: 1.5 }, { level: 0 }, { distanceMm: 0 }])
      await expect(invoke("target.show", args)).rejects.toMatchObject({ code: "invalid_args" });
  });

  it("says that lengths come from the baseline when nobody calibrated the display", async () => {
    const { tv, invoke } = await setUp();
    tv.viewers = [viewer({ calibrated: false, method: "none", pxPerMm: 96 / 25.4, fullscreen: false })];
    expect(await invoke("target.show")).toMatchObject({ spec: { scale: "baseline" }, method: "none", warnings: ["uncalibrated", "not_fullscreen"] });
  });

  it("is void once anything else was drawn or the page changed", async () => {
    const { tv, invoke } = await setUp();
    const shown = await invoke<ShownTarget>("target.show"), now = tv.describe();
    expect(targetVoid(shown, now)).toBeNull();
    for (const change of [{ dpr: 1 }, { px: { w: 3840, h: 2000 } }, { pxPerMm: 3 }, { visible: false }])
      expect(targetVoid(shown, { ...now, viewers: [viewer(change)] })).toBe("target_changed");
    expect(targetVoid(shown, { ...now, viewers: [viewer({ overlay: true })] })).toBe("display_covered");
    tv.draw("from devtools");
    expect(await invoke("target.describe")).toMatchObject({ fault: "target_changed" });
  });

  it("stays void after a look found the page's controls over it, until it is shown again", async () => {
    const { tv, display, invoke } = await setUp();
    await invoke("target.show");
    tv.viewers = [viewer({ overlay: true })];
    await display.status();
    tv.viewers = [viewer({ overlay: false })];
    expect(await invoke("target.describe")).toMatchObject({ fault: "display_covered" });
    await invoke("target.show");
    expect(await invoke("target.describe")).toMatchObject({ fault: null });
  });

  it("names what stops it, and the canvas stays", async () => {
    const { tv, display, invoke } = await setUp();
    display.push(1, "a");
    await vi.waitFor(() => expect(tv.drawn).toEqual(["a"]));
    await expect(invoke("target.show", { distanceMm: 12_000 })).rejects.toMatchObject({ code: "panel_small" });
    await vi.waitFor(() => expect(tv.drawn).toEqual(["a", "a"]));
    expect(await display.status()).toMatchObject({ targetRefusal: { code: "panel_small" } });
    tv.viewers = [viewer({ visible: false })];
    await expect(invoke("target.show")).rejects.toMatchObject({ code: "not_presented" });
    tv.viewers = [];
    await expect(invoke("target.show")).rejects.toMatchObject({ code: "no_viewer" });
    expect(await display.status()).toMatchObject({ targetRefusal: { code: "no_viewer" } });
    tv.viewers = [viewer()];
    expect(await display.status()).toMatchObject({ targetRefusal: null });
  });

  it("gives way to a window that opens, and is offered only while a display is connected", async () => {
    const { tv, hub, display, invoke } = await setUp();
    display.push(1, "a");
    await invoke("target.show");
    display.push(2, "b");
    await vi.waitFor(() => expect(tv.drawn.at(-1)).toBe("b"));
    hub.dialTeleCanvas(null);
    await vi.waitFor(() => expect(hub.dispatcher.offers("target.show")).toBe(false));
  });
});
