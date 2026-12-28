// Main-process window state machine
// exercised with fakes: a fake `spawn` (no BrowserWindow) and a fake
// end-the-running-app hook. Covers the welcome rule, app exclusivity with
// switching, busy refusal, the profiler singleton, and manifest
// collection.

import { afterEach, describe, expect, it, vi } from "vitest";
import { WINDOWS } from "@lib/windows";
import {
  WindowManager,
  type EndResult,
  type ManagedWindow,
  type WindowDescriptor,
} from "../electron/window-manager";

class FakeWindow implements ManagedWindow {
  destroyed = false;
  focused = 0;
  onClosed: (() => void) | null = null;
  /** A BrowserWindow is gone only some time after `close`. */
  unloadMs = 0;
  constructor(readonly desc: WindowDescriptor) {}
  get class() {
    return this.desc.class;
  }
  get appId() {
    return this.desc.appId;
  }
  get owner() {
    return this.desc.owner;
  }
  get key() {
    return this.desc.key;
  }
  get windowId() {
    return this.desc.windowId;
  }
  focus() {
    this.focused++;
  }
  closing = false;
  isClosing() {
    return this.closing;
  }
  close() {
    this.closing = true;
    // Mirrors BrowserWindow: close destroys, then fires "closed".
    const gone = () => { this.destroyed = true; this.onClosed?.(); };
    if (this.unloadMs) setTimeout(gone, this.unloadMs);
    else gone();
  }
  isDestroyed() {
    return this.destroyed;
  }
  getURL() {
    // Mirrors a real window: state-in-URL params (desc.search) are part of
    // the landing URL the manifest snapshots.
    return `test://${this.desc.entry}${this.desc.search ?? ""}`;
  }
  getBounds() {
    return { x: 1, y: 2, width: 300, height: 200 };
  }
  // Switch-inheritance display state (mutable so tests can stage it).
  fullscreen = false;
  maximized = false;
  isFullScreen() {
    return this.fullscreen;
  }
  isMaximized() {
    return this.maximized;
  }
}

function harness(endResult: EndResult | (() => Promise<EndResult>) = { ok: true }, active = true) {
  const spawned: FakeWindow[] = [];
  const refusals: string[] = [];
  const endCurrent = vi.fn(async () =>
    typeof endResult === "function" ? endResult() : endResult,
  );
  const manager = new WindowManager({
    spawn(desc) {
      const w = new FakeWindow(desc);
      // Wire the closed event the way main.ts does.
      w.onClosed = () => manager.onWindowClosed(w);
      spawned.push(w);
      return w;
    },
    isActive: () => active,
    endCurrent,
    notifyRefusal: (reason) => refusals.push(reason),
  });
  return { manager, spawned, endCurrent, refusals };
}

describe("WindowManager", () => {
  it("keeps one connector window when the active app switches and closes", async () => {
    const { manager, spawned, endCurrent } = harness();
    manager.open("welcome");
    const connector = manager.open("connector") as FakeWindow;
    expect(manager.open("connector")).toBe(connector);
    expect(connector.focused).toBe(1);
    expect(endCurrent).not.toHaveBeenCalled();
    expect(WINDOWS.connector.sandbox).toBe(true);

    await manager.openApp("mirror-link");
    await manager.openApp("manual-control");
    manager.appWindow()!.close();
    expect(connector.destroyed).toBe(false);
    expect(manager.windows().map(window => window.class)).toEqual(["connector", "welcome"]);
    expect(spawned.filter(window => window.class === "connector")).toEqual([connector]);
  });

  it("restores the connector window as a singleton with its stored layout", async () => {
    const { manager, spawned } = harness();
    const bounds = { x: 40, y: 60, width: 950, height: 660 };
    const url = "test://windows/connector.html?win=monitor-4";
    await manager.restore([{ class: "connector", bounds, url }]);
    expect(manager.open("connector")).toBe(spawned[0]);
    expect(spawned[0].desc).toMatchObject({ class: "connector", bounds, url, windowId: "monitor-4" });
  });

  it("reuses the decoder inspection window for each eye and closes both with MirrorLink", async () => {
    const { manager } = harness();
    await manager.openApp("mirror-link");
    const owner = manager.appWindow()!;
    const left = manager.open("debug", { session: "mirror-link", kind: "decoder-left" }, { owner: owner }) as FakeWindow;
    const right = manager.open("debug", { session: "mirror-link", kind: "decoder-right" }, { owner: owner }) as FakeWindow;
    expect(left).not.toBe(right);
    expect(manager.open("debug", { session: "mirror-link", kind: "decoder-left" }, { owner: owner })).toBe(left);
    expect(left.focused).toBe(1);
    owner.close();
    expect(left.isDestroyed()).toBe(true);
    expect(right.isDestroyed()).toBe(true);
  });

  it("focuses the live tour and its gallery without ending the app or duplicating windows", async () => {
    const { manager, endCurrent } = harness();
    await manager.openApp("multi-fovea");
    const owner = manager.appWindow() as FakeWindow;
    const gallery = manager.open("debug", { session: "multi-fovea", kind: "gallery" }, { owner: owner }) as FakeWindow;
    expect(new URLSearchParams(gallery.desc.search).get("owner")).toBe(owner.windowId);
    expect(manager.open("debug", { session: "multi-fovea", kind: "gallery" }, { owner: owner })).toBe(gallery);
    expect(gallery.focused).toBe(1);
    await manager.openApp("multi-fovea");
    expect(owner.focused).toBe(1);
    expect(endCurrent).not.toHaveBeenCalled();
    owner.close();
    expect(gallery.isDestroyed()).toBe(true);
  });

  it("ends the app, closes app-owned writers, then clears before starting a clean renderer", async () => {
    const { manager, spawned, endCurrent } = harness();
    await manager.openApp("manual-control");
    const old = spawned[0];
    old.maximized = true;
    const debug = manager.open("debug", { session: "manual-control", kind: "capture" }, { owner: old });
    const viewer = manager.open("viewer", { path: "/saved.fcap" });
    await manager.replaceApp(old, async (writers) => {
      expect(endCurrent).toHaveBeenCalledOnce();
      expect(writers).toEqual([old, debug]);
      expect(writers.every((writer) => writer.isDestroyed())).toBe(true);
      expect(manager.appWindow()).toBeNull();
      expect(manager.isSwitchingApp()).toBe(true);
    });
    const fresh = manager.appWindow() as FakeWindow;
    expect(fresh).not.toBe(old);
    expect(fresh.desc).toMatchObject({
      appId: "manual-control",
      resetLocalPreferences: true,
      maximized: true,
    });
    expect(viewer.isDestroyed()).toBe(false);
    expect(spawned.map((w) => w.class)).not.toContain("welcome");
  });

  it("preserves the current app and its preferences when the session is busy", async () => {
    const { manager, spawned } = harness({ ok: false, reason: "Recording is active" });
    await manager.openApp("mirror-link");
    const clear = vi.fn(async () => {});
    await expect(manager.replaceApp(spawned[0], clear)).rejects.toThrow("Recording is active");
    expect(clear).not.toHaveBeenCalled();
    expect(manager.appWindow()).toBe(spawned[0]);
    expect(manager.isSwitchingApp()).toBe(false);
  });

  it("boots to welcome and focuses (not respawns) an existing welcome", () => {
    const { manager, spawned } = harness();
    const first = manager.open("welcome");
    const second = manager.open("welcome");
    expect(spawned.length).toBe(1);
    expect(first).toBe(second);
    expect((second as FakeWindow).focused).toBe(1);
  });

  it("opening an app from welcome ends what runs, closes welcome, then spawns the app", async () => {
    const { manager, spawned, endCurrent } = harness();
    const welcome = manager.open("welcome") as FakeWindow;
    await manager.openApp("manage-cameras");
    expect(endCurrent).toHaveBeenCalledTimes(1);
    expect(welcome.destroyed).toBe(true); // adopted default 1: welcome closes on app open
    const app = manager.appWindow();
    expect(app?.appId).toBe("manage-cameras");
    expect(spawned.length).toBe(2);
  });

  it.each([[true, 1], [false, 0]])("focuses an open window only while FoveaCam is the active app (%s)", async (active, times) => {
    const { manager, spawned } = harness({ ok: false, reason: "recording" }, active);
    const settings = manager.open("config") as FakeWindow;
    manager.open("config");
    expect(settings.focused).toBe(times);
    await manager.openApp("manual-control");
    await manager.openApp("manual-control", { by: "agent" });
    const app = spawned.at(-1)!;
    expect(app.focused).toBe(times);
    expect(await manager.openApp("mirror-link", { by: "agent" })).toMatchObject({ refused: { code: "busy" } });
    expect(app.focused).toBe(2 * times);
  });

  it("opening the already-open app focuses it and ends nothing", async () => {
    const { manager, endCurrent, spawned } = harness();
    await manager.openApp("manage-cameras"); // no holders yet — spawns directly
    expect(endCurrent).not.toHaveBeenCalled();
    await manager.openApp("manage-cameras");
    expect(endCurrent).not.toHaveBeenCalled();
    expect(spawned.length).toBe(1);
    expect(spawned[0].focused).toBe(1);
  });

  it("switching apps ends A before its window closes and B spawns", async () => {
    const order: string[] = [];
    const { manager, spawned } = harness(async () => {
      order.push("end-A");
      return { ok: true };
    });
    await manager.openApp("manage-cameras");
    const a = spawned[0];
    const origClose = a.close.bind(a);
    a.close = () => {
      order.push("close-A");
      origClose();
    };
    await manager.openApp("disparity-scope");
    order.push(`spawned:${manager.appWindow()?.appId}`);
    expect(order).toEqual(["end-A", "close-A", "spawned:disparity-scope"]);
    expect(a.destroyed).toBe(true);
  });

  it("refuses the switch (keeping A) when it is busy", async () => {
    const { manager, spawned, refusals } = harness({
      ok: false,
      reason: "manual-control: recording in progress",
    });
    await manager.openApp("manual-control");
    const a = spawned[0];
    await manager.openApp("disparity-scope");
    expect(refusals).toEqual(["manual-control: recording in progress"]);
    expect(a.destroyed).toBe(false); // A stays
    expect(manager.appWindow()?.appId).toBe("manual-control");
    expect(spawned.length).toBe(1); // B never spawned
  });

  it.each(["manual-control", "disparity-scope"])("an open while the app's window is closing waits for it, then opens %s", async (next) => {
    const { manager, spawned, endCurrent, refusals } = harness(async () =>
      spawned[0].destroyed ? { ok: true } : { ok: false, reason: "recording in progress" });
    await manager.openApp("manual-control");
    const [old] = spawned;
    old.unloadMs = 20;
    old.close();
    await manager.openApp(next);
    expect(old.destroyed).toBe(true);
    expect(old.focused).toBe(0);
    expect([endCurrent.mock.calls.length, refusals]).toEqual([1, []]);
    expect(manager.windows().map(({ class: cls, appId }) => [cls, appId])).toEqual([["app", next]]);
  });

  it("says why an app did not open when the window before it never closes", async () => {
    vi.useFakeTimers();
    try {
      const { manager, spawned, refusals } = harness();
      await manager.openApp("manual-control");
      spawned[0].unloadMs = 60_000;
      spawned[0].close();
      const shown = manager.openApp("disparity-scope");
      const answered = manager.openApp("disparity-scope", { by: "agent" });
      await vi.advanceTimersByTimeAsync(6_000);
      await shown;
      expect(await answered).toEqual({ refused: { code: "not_closed", reason: "The previous sub-app did not close in time." } });
      expect(refusals).toEqual(["The previous sub-app did not close in time."]);
      expect(spawned).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("tells a caller without a window why, and shows it no dialog", async () => {
    const { manager, refusals, spawned } = harness({ ok: false, reason: "manual-control: recording in progress" });
    await manager.openApp("manual-control");
    expect(await manager.openApp("disparity-scope", { by: "agent" })).toEqual({ refused: { code: "busy", reason: "manual-control: recording in progress" } });
    expect(refusals).toEqual([]);
    expect(spawned.length).toBe(1);
  });

  it("welcome respawns when the last app window closes", async () => {
    const { manager, spawned } = harness();
    await manager.openApp("manage-cameras");
    (spawned[0] as FakeWindow).close(); // user closes the app window
    const welcome = manager.windows().find((w) => w.class === "welcome");
    expect(welcome).toBeDefined();
  });

  // Switch inheritance: the replacement window lands on the
  // same bounds + full-screen/maximized state as the window it replaces — in
  // BOTH directions (welcome→app at switch; app→welcome via the welcome rule,
  // answered from the adapter's last-known snapshot post-destroy).
  it("welcome→app switch inherits bounds + fullscreen from the welcome window", async () => {
    const { manager, spawned } = harness();
    const welcome = manager.open("welcome") as FakeWindow;
    welcome.fullscreen = true;
    await manager.openApp("manage-cameras");
    const app = spawned.find((w) => w.class === "app")!;
    expect(app.desc.bounds).toEqual(welcome.getBounds());
    expect(app.desc.fullscreen).toBe(true);
  });

  it("app→welcome respawn inherits the closed app window's display state", async () => {
    const { manager, spawned } = harness();
    await manager.openApp("manage-cameras");
    const app = spawned[0] as FakeWindow;
    app.maximized = true;
    app.close();
    const welcome = spawned.find((w) => w.class === "welcome")!;
    expect(welcome.desc.bounds).toEqual(app.getBounds());
    expect(welcome.desc.maximized).toBe(true);
  });

  it("closing the welcome window itself does not respawn it", () => {
    const { manager, spawned } = harness();
    manager.open("welcome");
    (spawned[0] as FakeWindow).close();
    expect(manager.windows().length).toBe(0);
    expect(spawned.length).toBe(1);
  });

  it("does not respawn welcome for the app window closed mid-switch", async () => {
    const { manager, spawned } = harness();
    await manager.openApp("manage-cameras");
    await manager.openApp("disparity-scope"); // closes A mid-switch
    const classes = manager.windows().map((w) => w.class);
    expect(classes).toEqual(["app"]); // no welcome sneaked in during the gap
    expect(spawned.filter((w) => w.class === "welcome").length).toBe(0);
  });

  it("profiler pins per instance and does not count toward the welcome rule", async () => {
    const { manager, spawned, endCurrent } = harness();
    // Same instance → re-focuses the existing profiler (one per instance).
    const first = manager.open("profiler", { instance: "hw-1", session: "manual-control" });
    const again = manager.open("profiler", { instance: "hw-1", session: "manual-control" });
    expect(again).toBe(first);
    expect((first as FakeWindow).focused).toBe(1);
    expect(spawned.filter((w) => w.class === "profiler").length).toBe(1);
    // A NEW instance opens a SECOND profiler — the two coexist, each pinned.
    manager.open("profiler", { instance: "hw-2", session: "disparity-scope" });
    expect(spawned.filter((w) => w.class === "profiler").length).toBe(2);
    // The binding + session ride the URL query (title bar + connect broker).
    expect(first.getURL()).toContain("instance=hw-1");
    expect(first.getURL()).toContain("session=manual-control");
    // Opening an app with only profilers open ends nothing — there
    // are no camera-holding windows.
    await manager.openApp("manage-cameras");
    expect(endCurrent).not.toHaveBeenCalled();
    // Closing the app respawns welcome even though the profilers stay open.
    manager.appWindow()!.close();
    expect(manager.windows().map((w) => w.class).sort()).toEqual([
      "profiler",
      "profiler",
      "welcome",
    ]);
  });

  it("unbound profilers (opened with no live instance) share one window", () => {
    const { manager, spawned } = harness();
    manager.open("profiler");
    manager.open("profiler");
    expect(spawned.filter((w) => w.class === "profiler").length).toBe(1);
    expect(spawned[0].getURL()).not.toContain("instance=");
  });

  it("suppresses the welcome rule while quitting", async () => {
    const { manager, spawned } = harness();
    await manager.openApp("manage-cameras");
    manager.markQuitting();
    (spawned[0] as FakeWindow).close();
    expect(manager.windows().length).toBe(0);
  });

  it("collects a manifest snapshot of every open window", async () => {
    const { manager } = harness();
    manager.open("profiler");
    await manager.openApp("manage-cameras");
    const manifest = manager.collectManifest();
    expect(manifest.version).toBe(1);
    expect(manifest.windows.length).toBe(2);
    const appEntry = manifest.windows.find((w) => w.class === "app");
    expect(appEntry).toMatchObject({
      appId: "manage-cameras",
      bounds: { x: 1, y: 2, width: 300, height: 200 },
    });
    // The landing URL carries the minted stable id.
    expect(appEntry!.url).toMatch(/^test:\/\/windows\/manage-cameras\.html\?win=manage-cameras-\d+$/);
  });

  it("restores a plan: app + profiler, bounds/url forwarded to spawn", async () => {
    const { manager, spawned } = harness();
    await manager.restore([
      { class: "profiler" },
      {
        class: "app",
        appId: "disparity-scope",
        url: "test://windows/disparity-scope.html",
        bounds: { x: 5, y: 6, width: 700, height: 500 },
      },
    ]);
    expect(spawned.map((w) => w.class).sort()).toEqual(["app", "profiler"]);
    const app = spawned.find((w) => w.class === "app")!;
    expect(app.desc.bounds).toEqual({ x: 5, y: 6, width: 700, height: 500 });
    expect(app.desc.url).toBe("test://windows/disparity-scope.html");
  });

  // --- projection windows -------------------

  it("allows multiple projection windows (0..N, never a singleton)", () => {
    const { manager, spawned } = harness();
    manager.open("projection", { session: "tracking", frame: "C" });
    manager.open("projection", { session: "tracking", frame: "C" }); // same stream twice is fine
    manager.open("projection", { session: "manual-control", frame: "L" });
    expect(spawned.filter((w) => w.class === "projection").length).toBe(3);
    expect(spawned[0].desc.search).toBe("?session=tracking&frame=C&win=projection-1");
    expect(spawned[2].desc.search).toBe("?session=manual-control&frame=L&win=projection-3");
  });

  it("projections don't count for the welcome rule and survive app close", async () => {
    const { manager, spawned } = harness();
    await manager.openApp("manual-control");
    const projection = manager.open("projection", { session: "tracking", frame: "C" }) as FakeWindow;
    // Closing the app respawns welcome even though a projection stays open…
    manager.appWindow()!.close();
    expect(manager.windows().map((w) => w.class).sort()).toEqual(["projection", "welcome"]);
    expect(projection.destroyed).toBe(false); // survives its source app's close
    // …and closing the projection itself never conjures anything.
    const before = spawned.length;
    projection.close();
    expect(spawned.length).toBe(before);
  });

  it("app switching closes no projection", async () => {
    const { manager, spawned, endCurrent } = harness();
    await manager.openApp("manual-control");
    const projection = manager.open("projection", { session: "tracking", frame: "C" }) as FakeWindow;
    endCurrent.mockClear();
    await manager.openApp("disparity-scope");
    expect(endCurrent).toHaveBeenCalledTimes(1); // the app ended…
    expect(projection.destroyed).toBe(false); // …the projection untouched
    expect(manager.appWindow()?.appId).toBe("disparity-scope");
  });

  it("manifest round-trips projections including their URL params", () => {
    const { manager } = harness();
    manager.open("projection", { session: "tracking", frame: "C" });
    manager.open("projection", { session: "manual-control", frame: "center" });
    const manifest = manager.collectManifest();
    const projections = manifest.windows.filter((w) => w.class === "projection");
    expect(projections.map((w) => w.url)).toEqual([
      "test://windows/projection.html?session=tracking&frame=C&win=projection-1",
      "test://windows/projection.html?session=manual-control&frame=center&win=projection-2",
    ]);
  });

  it("restore re-derives a projection's search params from its persisted URL", async () => {
    const { manager, spawned } = harness();
    await manager.restore([
      {
        class: "projection",
        url: "http://localhost:5173/windows/projection.html?session=tracking&frame=C",
        bounds: { x: 9, y: 9, width: 640, height: 480 },
      },
    ]);
    const w = spawned.find((s) => s.class === "projection")!;
    expect(w.desc.search).toBe("?session=tracking&frame=C&win=projection-1");
    expect(w.desc.bounds).toEqual({ x: 9, y: 9, width: 640, height: 480 });
  });

  // --- recorder viewer windows -----------

  it("viewer windows: 0..N across files but exactly one per file", () => {
    const { manager, spawned } = harness();
    const first = manager.open("viewer", { path: "/tmp/a.fovea" }) as FakeWindow;
    const again = manager.open("viewer", { path: "/tmp/a.fovea" }) as FakeWindow; // same file → focus
    const other = manager.open("viewer", { path: "/tmp/b.fovea" }) as FakeWindow;
    expect(spawned.filter((w) => w.class === "viewer").length).toBe(2);
    expect(again).toBe(first);
    expect(first.focused).toBe(1);
    expect(other).not.toBe(first);
    expect(first.desc.search).toBe("?path=%2Ftmp%2Fa.fovea&win=viewer-1");
    expect(first.desc.key).toBe("/tmp/a.fovea");
  });

  it("closing a viewed file's window allows re-opening it fresh", () => {
    const { manager, spawned } = harness();
    const first = manager.open("viewer", { path: "/tmp/a.fovea" }) as FakeWindow;
    first.close();
    const second = manager.open("viewer", { path: "/tmp/a.fovea" }) as FakeWindow;
    expect(second).not.toBe(first);
    expect(spawned.length).toBe(2);
  });

  it("viewers don't count for the welcome rule and survive app switching", async () => {
    const { manager, spawned, endCurrent } = harness();
    await manager.openApp("manual-control");
    const v = manager.open("viewer", { path: "/tmp/a.fovea" }) as FakeWindow;
    await manager.openApp("disparity-scope");
    expect(endCurrent).toHaveBeenCalledTimes(1);
    expect(v.destroyed).toBe(false); // untouched by exclusivity
    manager.appWindow()!.close();
    expect(manager.windows().map((w) => w.class).sort()).toEqual(["viewer", "welcome"]);
    // Closing the viewer itself conjures nothing.
    const before = spawned.length;
    v.close();
    expect(spawned.length).toBe(before);
  });

  it("manifest round-trips viewers; restore routes through the per-file dedupe", async () => {
    const { manager } = harness();
    manager.open("viewer", { path: "/tmp/a.fovea" });
    const manifest = manager.collectManifest();
    expect(manifest.windows[0]).toMatchObject({
      class: "viewer",
      url: "test://windows/viewer.html?path=%2Ftmp%2Fa.fovea&win=viewer-1",
    });
    // Restore a plan that (pathologically) lists the same file twice — the
    // dedupe holds because restore routes through openViewer.
    const fresh = harness();
    await fresh.manager.restore([
      { class: "viewer", url: "test://windows/viewer.html?path=%2Ftmp%2Fa.fovea" },
      { class: "viewer", url: "test://windows/viewer.html?path=%2Ftmp%2Fa.fovea" },
    ]);
    expect(fresh.spawned.filter((w) => w.class === "viewer").length).toBe(1);
    expect(fresh.spawned[0].desc.key).toBe("/tmp/a.fovea");
  });

  const child = (manager: WindowManager, pane: string, owner: ManagedWindow) =>
    manager.open("projection", { pane }, { owner }) as FakeWindow;

  it("childrenOf walks the windows owned by a parent", async () => {
    const { manager } = harness();
    await manager.openApp("manual-control");
    const app = manager.appWindow()!;
    const a = child(manager, "dbg:a", app);
    const b = child(manager, "dbg:b", app);
    const kids = manager.childrenOf(app);
    expect(kids).toHaveLength(2);
    expect(kids).toContain(a);
    expect(kids).toContain(b);
    expect(manager.childrenOf(a)).toEqual([]); // no grandchildren
  });

  it("survive-policy children stay open when their owner closes (default)", async () => {
    const { manager } = harness();
    await manager.openApp("manual-control");
    const app = manager.appWindow()! as FakeWindow;
    const c = child(manager, "proj", app); // projection = survive
    app.close();
    expect(c.destroyed).toBe(false);
  });

  it("cascade-policy children close with their owner (and grandchildren too)", async () => {
    // Temporarily make `projection` a cascade class (2b's debug drawer will be
    // the real cascade class); restored in afterEach below.
    WINDOWS.projection.onOwnerClose = "cascade";
    const { manager } = harness();
    await manager.openApp("manual-control");
    const app = manager.appWindow()! as FakeWindow;
    const c = child(manager, "dbg", app);
    const grandchild = child(manager, "dbg2", c); // owned by the child
    expect(c.destroyed).toBe(false);
    app.close();
    expect(c.destroyed).toBe(true); // cascaded with the app
    expect(grandchild.destroyed).toBe(true); // and the grandchild with it
  });

  it("toggle opens on first call and closes on the second (same key)", () => {
    const { manager, spawned } = harness();
    const w = manager.toggle("debug", { session: "k" }) as FakeWindow;
    expect(w).not.toBeNull();
    expect(spawned.length).toBe(1);
    expect(manager.toggle("debug", { session: "k" })).toBeNull();
    expect(w.destroyed).toBe(true);
  });

  it("toggle re-opens a fresh window after being toggled closed", () => {
    const { manager, spawned } = harness();
    manager.toggle("debug", { session: "k" });
    manager.toggle("debug", { session: "k" }); // close
    const again = manager.toggle("debug", { session: "k" });
    expect(again).not.toBeNull();
    expect(spawned.length).toBe(2); // dedupe held while open; two distinct spawns
  });

  // --- debug sub-window (WS2 2b, the FIRST real owner-setter) --------------

  it("toggleDebug opens a cascade-owned debug window keyed by session + kind", async () => {
    const { manager } = harness();
    await manager.openApp("manual-control");
    const app = manager.appWindow()! as FakeWindow;
    const dbg = manager.toggle("debug", { session: "tracking", kind: "debugger" }, { owner: app }) as FakeWindow;
    expect(dbg).not.toBeNull();
    expect(dbg.class).toBe("debug");
    expect(dbg.owner).toBe(app);
    expect(dbg.key).toBe("debug:tracking:debugger"); // kind defaults to debugger
    expect(manager.childrenOf(app)).toContain(dbg);
    // The session name + kind ride the URL; no `frame` arg any more (the
    // mounted module component resolves its own subscriptions from the session).
    const params = new URLSearchParams(dbg.desc.search);
    expect(params.get("session")).toBe("tracking");
    expect(params.get("kind")).toBe("debugger");
    expect(params.has("frame")).toBe(false);
  });

  it("kinds are independent: a session's debugger and capture windows coexist", async () => {
    const { manager } = harness();
    await manager.openApp("manual-control");
    const app = manager.appWindow()! as FakeWindow;
    const debugger_ = manager.toggle("debug", { session: "manual-control", kind: "debugger" }, { owner: app }) as FakeWindow;
    const capture = manager.toggle("debug", { session: "manual-control", kind: "capture" }, { owner: app }) as FakeWindow;
    expect(debugger_).not.toBe(capture); // distinct kinds ⇒ two windows
    expect(debugger_.key).toBe("debug:manual-control:debugger");
    expect(capture.key).toBe("debug:manual-control:capture");
    expect(new URLSearchParams(capture.desc.search).get("kind")).toBe("capture");
    expect(manager.childrenOf(app)).toHaveLength(2);
    // Both cascade with the owner app.
    app.close();
    expect(debugger_.destroyed).toBe(true);
    expect(capture.destroyed).toBe(true);
  });

  it("toggleDebug dedupes per (session, kind): re-toggling one kind leaves the other", async () => {
    const { manager } = harness();
    await manager.openApp("manual-control");
    const app = manager.appWindow()! as FakeWindow;
    const debugger_ = manager.toggle("debug", { session: "manual-control", kind: "debugger" }, { owner: app }) as FakeWindow;
    const capture = manager.toggle("debug", { session: "manual-control", kind: "capture" }, { owner: app }) as FakeWindow;
    // Toggling the capture window off closes ONLY it — the debugger stays.
    expect(manager.toggle("debug", { session: "manual-control", kind: "capture" }, { owner: app })).toBeNull();
    expect(capture.destroyed).toBe(true);
    expect(debugger_.destroyed).toBe(false);
    expect(manager.childrenOf(app)).toEqual([debugger_]);
  });

  it("toggleDebug is a real toggle (second call on the same session closes it)", async () => {
    const { manager } = harness();
    await manager.openApp("manual-control");
    const app = manager.appWindow()!;
    const dbg = manager.toggle("debug", { session: "tracking", kind: "debugger" }, { owner: app }) as FakeWindow;
    expect(manager.toggle("debug", { session: "tracking", kind: "debugger" }, { owner: app })).toBeNull();
    expect(dbg.destroyed).toBe(true);
  });

  it("the debug window cascade-closes when its owner app closes", async () => {
    const { manager } = harness();
    await manager.openApp("manual-control");
    const app = manager.appWindow()! as FakeWindow;
    const dbg = manager.toggle("debug", { session: "tracking", kind: "debugger" }, { owner: app }) as FakeWindow;
    app.close();
    expect(dbg.destroyed).toBe(true); // debug is the cascade class
  });

  it("the debug window cascade-closes when its owner app is switched away", async () => {
    const { manager } = harness();
    await manager.openApp("manual-control");
    const app = manager.appWindow()! as FakeWindow;
    const dbg = manager.toggle("debug", { session: "tracking", kind: "debugger" }, { owner: app }) as FakeWindow;
    await manager.openApp("disparity-scope");
    expect(dbg.destroyed).toBe(true);
    expect(manager.appWindow()?.appId).toBe("disparity-scope");
  });

  it("supports one debug window per session; all cascade with the owner app", async () => {
    const { manager } = harness();
    await manager.openApp("manual-control");
    const app = manager.appWindow()! as FakeWindow;
    const d1 = manager.toggle("debug", { session: "tracking", kind: "debugger" }, { owner: app }) as FakeWindow;
    const d2 = manager.toggle("debug", { session: "manual-control", kind: "debugger" }, { owner: app }) as FakeWindow;
    expect(d1).not.toBe(d2); // distinct keys ⇒ two windows
    expect(d1.key).toBe("debug:tracking:debugger");
    expect(d2.key).toBe("debug:manual-control:debugger");
    expect(manager.childrenOf(app)).toHaveLength(2);
    app.close();
    expect(d1.destroyed).toBe(true);
    expect(d2.destroyed).toBe(true);
  });

  it("toggleDebug with no app window spawns an ownerless (non-cascading) debug window", () => {
    // Defensive: no owner ⇒ nothing cascades it (it just lives until closed).
    const { manager } = harness();
    const dbg = manager.toggle("debug", { session: "tracking", kind: "debugger" }) as FakeWindow;
    expect(dbg).not.toBeNull();
    expect(dbg.owner).toBeUndefined();
  });
});

// Restore any per-test WINDOWS policy mutation (the cascade test flips
// `projection` to cascade) so class metadata stays pristine for other suites.
afterEach(() => {
  WINDOWS.projection.onOwnerClose = "survive";
});

describe("stable window identity", () => {
  it("mints unique <appId|class>-<n> ids and stamps ?win= into the spawn search", async () => {
    const { manager, spawned } = harness();
    manager.open("welcome");
    await manager.openApp("manage-cameras");
    const [welcome, app] = spawned;
    expect(welcome.windowId).toBe("welcome-1");
    expect(app.windowId).toBe("manage-cameras-2");
    // The id rides the landing URL so the renderer can read its own identity.
    expect(new URLSearchParams(welcome.desc.search).get("win")).toBe("welcome-1");
    expect(new URLSearchParams(app.desc.search).get("win")).toBe("manage-cameras-2");
  });

  it("keeps existing state-in-URL params when stamping the id", () => {
    const { manager, spawned } = harness();
    manager.open("projection", { session: "tracking", frame: "C" });
    const params = new URLSearchParams(spawned[0].desc.search);
    expect(params.get("session")).toBe("tracking");
    expect(params.get("frame")).toBe("C");
    expect(params.get("win")).toBe("projection-1");
  });

  it("recovers a restored URL's id instead of re-minting, and dodges live collisions", () => {
    const { manager, spawned } = harness();
    // Manifest restore: the persisted URL carries the pre-restart id.
    manager.open("projection",
      { session: "tracking", frame: "C" },
      { url: "test://windows/projection.html?session=tracking&frame=C&win=projection-7" },
    );
    expect(spawned[0].windowId).toBe("projection-7");
    // Restored windows keep their ids; fresh mints must not collide with them.
    const fresh = manager.open("projection", { session: "t2", frame: "L" });
    expect(fresh.windowId).not.toBe("projection-7");
    expect(new Set(manager.windows().map((w) => w.windowId)).size).toBe(2);
  });

  it("distinct live windows never share an id", () => {
    const { manager } = harness();
    manager.open("projection", { session: "a", frame: "C" });
    manager.open("projection", { session: "b", frame: "C" });
    manager.open("viewer", { path: "/tmp/x.fovea" });
    const ids = manager.windows().map((w) => w.windowId);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("WindowManager — quit and restart", () => {
  it("a switch answered during quit spawns nothing", async () => {
    let release!: (r: EndResult) => void;
    const { manager, spawned } = harness(() => new Promise<EndResult>((r) => (release = r)));
    await manager.openApp("manual-control");
    const switching = manager.openApp("mirror-link");
    await Promise.resolve();
    manager.markQuitting();
    release({ ok: true });
    await switching;
    expect(spawned.filter((w) => w.appId === "mirror-link")).toEqual([]);
  });

  it("refuses every new window once quitting", async () => {
    const { manager, spawned } = harness();
    manager.markQuitting();
    expect(manager.open("viewer", { path: "/done.fcap" })).toBeNull();
    expect(manager.open("welcome")).toBeNull();
    await manager.openApp("manual-control");
    expect(spawned).toEqual([]);
  });

  it("restarts a crashed app in place without clearing preferences", async () => {
    const { manager, spawned, endCurrent } = harness();
    await manager.openApp("mirror-link");
    const old = spawned[0] as FakeWindow;
    old.maximized = true;
    old.unloadMs = 20;
    await manager.replaceApp(old);
    const fresh = manager.appWindow() as FakeWindow;
    expect(fresh).not.toBe(old);
    expect(old.isDestroyed()).toBe(true);
    expect(fresh.desc).toMatchObject({ appId: "mirror-link", maximized: true });
    expect(fresh.desc.resetLocalPreferences).toBeUndefined();
    expect(endCurrent).toHaveBeenCalledOnce();
    expect(spawned.map((w) => w.class)).not.toContain("welcome");
  });
});
