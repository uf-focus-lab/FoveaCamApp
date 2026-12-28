// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Main-process window state machine, deliberately Electron-free (injected deps,
// unit-tested with fakes): open-window registry by class, the welcome rule, app
// exclusivity with switching, switch inheritance, and manifest
// collection for dev restart.
// spec: docs/spec/application/windows.md#window-manager

import {
  appById,
  entryFor,
  WINDOW_ID_PARAM,
  WINDOWS,
  type WindowClass,
  type WindowParams,
} from "@lib/windows";
import type { ManifestWindow, WindowBounds, WindowManifest } from "./window-manifest.js";

export interface WindowDescriptor {
  class: WindowClass;
  appId?: string;
  /** Clear origin-local app preferences before the replacement renderer mounts. */
  resetLocalPreferences?: true;
  /** Entry path relative to the renderer root (dev URL / dist file). */
  entry: string;
  /** URL query string (starts with "?") carrying state-in-URL params —
   *  appended to the dev-server URL or passed as
   *  `loadFile`'s `search` in a packaged build. */
  search?: string;
  /** Restore geometry (from a manifest); spawn uses defaults when absent. */
  bounds?: WindowBounds;
  /** Spawn full-screen / maximized — inherited from the switched-from window
   *  on welcome↔app switches so the new window lands exactly where (and how)
   *  the old one was. */
  fullscreen?: boolean;
  maximized?: boolean;
  /** Full landing URL to restore (overrides `entry` when given — carries the
   *  state params). */
  url?: string;
  /** The parent window this one belongs to (a sub-window of an app).
   *  When the owner closes, this window's class `onOwnerClose` policy decides
   *  whether it cascades closed or survives. Undefined for top-level windows. */
  owner?: ManagedWindow;
  /** Open-or-focus identity (`WindowManager.open`). */
  key?: string;
  /** Stable per-instance id: minted by the manager at spawn
   *  (`<appId|class>-<n>`, unique among LIVE windows) and threaded into the
   *  window URL as `?win=` so the renderer knows its own identity and it
   *  survives reloads + manifest restores. Callers never set this — the
   *  manager's `spawn()` wrapper fills it (or recovers it from a restored
   *  URL). */
  windowId?: string;
}

/** The window handle surface the manager needs — main.ts adapts a real
 *  BrowserWindow onto this; tests use fakes. */
export interface ManagedWindow {
  readonly class: WindowClass;
  readonly appId?: string;
  /** Mirror of `WindowDescriptor.owner` (sub-windows only). */
  readonly owner?: ManagedWindow;
  /** Mirror of `WindowDescriptor.key`. */
  readonly key?: string;
  /** Mirror of `WindowDescriptor.windowId` — every spawned window has
   *  one (optional only for fakes/tests). */
  readonly windowId?: string;
  focus(): void;
  close(): void;
  isDestroyed(): boolean;
  /** Its close is under way: a BrowserWindow first unloads its page. */
  isClosing?(): boolean;
  getURL(): string;
  getBounds(): WindowBounds;
  /** Display state for switch inheritance. Optional (pre-existing fakes);
   *  main.ts's adapter answers from a last-known snapshot once the
   *  BrowserWindow is destroyed (the welcome rule fires AFTER close). */
  isFullScreen?(): boolean;
  isMaximized?(): boolean;
}

/** The switch-inheritance snapshot of a window's display state. */
function displayStateOf(w: ManagedWindow): {
  bounds: WindowBounds;
  fullscreen: boolean;
  maximized: boolean;
} {
  return {
    bounds: w.getBounds(),
    fullscreen: w.isFullScreen?.() ?? false,
    maximized: w.isMaximized?.() ?? false,
  };
}

export interface EndResult {
  ok: boolean;
  reason?: string;
}

/** Query string of a (possibly invalid/absent) URL, or undefined. */
function searchOf(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).search || undefined;
  } catch {
    return undefined;
  }
}

function paramsOf(url: string | undefined): WindowParams {
  return Object.fromEntries(new URLSearchParams(searchOf(url)));
}

/** undefined = no identity (always spawn); null = required params missing. */
function keyFor(cls: WindowClass, params: WindowParams): string | undefined | null {
  const spec = WINDOWS[cls];
  if (spec.key) return spec.key(params) ?? null;
  return spec.singleton ? cls : undefined;
}

export interface OpenOptions {
  owner?: ManagedWindow;
  bounds?: WindowBounds;
  url?: string;
  fullscreen?: boolean;
  maximized?: boolean;
}

/** The `?win=` id carried by a (possibly absent) URL or search string — how a
 *  manifest-restored window keeps its pre-restart identity. */
export function windowIdOf(urlOrSearch: string | undefined): string | undefined {
  if (!urlOrSearch) return undefined;
  const search = urlOrSearch.startsWith("?") ? urlOrSearch : searchOf(urlOrSearch);
  if (!search) return undefined;
  return new URLSearchParams(search).get(WINDOW_ID_PARAM) ?? undefined;
}

export interface WindowManagerDeps {
  spawn(desc: WindowDescriptor): ManagedWindow;
  /** FoveaCam is the active app: only then may a window that is open take the focus. */
  isActive(): boolean;
  /** End the running app's process; `ok: false`: it is busy, nothing was touched and it stays.
   *  Settles once it is ending. The next app waits for its hardware. */
  endCurrent(): Promise<EndResult>;
  /** Tells the user why the app did not open: the running one is `busy`, or the opening failed. */
  notifyRefusal(reason: string, busy?: boolean): void;
}

/** How long a closing window may take to unload its page. */
const CLOSE_MS = 3000;

/** Who opens an app: the operator is shown a refusal, the Agent is answered it. */
export type Opener = "operator" | "agent";
export type OpenRefusal = {
  /** `busy`: the app that runs is in the middle of something and stays. `ending`: FoveaCam is closing.
   *  `not_closed`: the window before did not go. `ended`: its window is there, its process is not. */
  code: "unknown_app" | "busy" | "ending" | "not_closed" | "ended" | "failed";
  reason: string;
};
const ENDING: OpenRefusal = { code: "ending", reason: "FoveaCam is closing." };
class NotClosed extends Error {}

export class WindowManager {
  private readonly tracked = new Set<ManagedWindow>();
  // Serializes switches: a second openApp while one is under way queues
  // behind it instead of racing its end and spawn.
  private switching: Promise<void> = Promise.resolve();
  private inSwitch = false;
  private readonly closing = new Map<ManagedWindow, () => void>();
  private quitting = false;

  constructor(private readonly deps: WindowManagerDeps) {}

  /** All open (non-destroyed) windows, pruning any that died silently. */
  windows(): ManagedWindow[] {
    for (const w of [...this.tracked])
      if (w.isDestroyed()) this.tracked.delete(w);
    return [...this.tracked];
  }

  private focus(win: ManagedWindow): void {
    if (this.deps.isActive()) win.focus();
  }

  private byClass(cls: WindowClass): ManagedWindow[] {
    return this.windows().filter((w) => w.class === cls);
  }

  appWindow(): ManagedWindow | null {
    return this.byClass("app")[0] ?? null;
  }

  isSwitchingApp(): boolean {
    return this.inSwitch;
  }

  /** Open sub-windows owned by `win`. */
  childrenOf(win: ManagedWindow): ManagedWindow[] {
    return this.windows().filter((w) => w.owner === win);
  }

  /** Main.ts must call this from the BrowserWindow "closed" event. */
  onWindowClosed(win: ManagedWindow): void {
    this.tracked.delete(win);
    this.closing.get(win)?.();
    // Cascade-close owned children whose CLASS opts into it. A
    // `survive` child (projection/viewer default) stays open with its frozen
    // last frame; a `cascade` child closes with its owner.
    // Closing a child re-enters here for it, so grandchildren cascade too.
    for (const child of this.childrenOf(win))
      if (WINDOWS[child.class].onOwnerClose === "cascade" && !child.isDestroyed())
        child.close();
    // Welcome rule: whenever zero app windows are open, the welcome window
    // comes back — but only when an APP window closing got us there (closing
    // welcome itself must not respawn it under the user's cursor), and not
    // mid-switch (the gap between "A closed" and "B spawned" is not "no app
    // open") or during quit.
    if (!WINDOWS[win.class].countsForWelcome) return;
    if (this.quitting || this.inSwitch) return;
    // Switch inheritance (app→welcome direction): the respawned welcome lands
    // where the closed app window was. The BrowserWindow is destroyed by now —
    // main.ts's adapter answers these from its last-known snapshot.
    if (this.appWindow() === null) this.open("welcome", {}, displayStateOf(win));
  }

  /** Closes `win`, unless that is under way, and waits until it is gone. */
  private async close(win: ManagedWindow): Promise<void> {
    if (win.isDestroyed()) return;
    const gone = Promise.withResolvers<void>();
    const late = setTimeout(() => gone.reject(new NotClosed("The previous sub-app did not close in time.")), CLOSE_MS);
    this.closing.set(win, gone.resolve);
    try {
      if (!win.isClosing?.()) win.close();
      await gone.promise;
    } finally {
      clearTimeout(late);
      this.closing.delete(win);
    }
  }

  /** App is quitting — stop enforcing the welcome rule and refuse new windows. */
  markQuitting(): void {
    this.quitting = true;
  }

  /** Quit teardown: close owned
   *  sub-windows FIRST so their `onOwnerClose` cascade runs before the app/top
   *  windows they belong to, then everything else — establishing the
   *  window-first order (sub-windows → app windows → orchestrator handshake).
   *  `markQuitting()` must already have suspended the welcome rule so no
   *  respawn races this. Idempotent; safe to call once from `before-quit`. */
  closeAll(): void {
    const all = this.windows();
    const owned = all.filter((w) => w.owner);
    const rest = all.filter((w) => !w.owner);
    for (const w of owned) if (!w.isDestroyed()) w.close();
    for (const w of rest) if (!w.isDestroyed()) w.close();
  }

  private track(win: ManagedWindow): ManagedWindow {
    this.tracked.add(win);
    return win;
  }

  // Stable per-instance window identity. Monotonic mint counter —
  // uniqueness matters among LIVE windows (+ stability across reloads/manifest
  // restores, which recover the id from the persisted URL); collisions after
  // a restore are dodged by probing the live set.
  private idCounter = 0;

  /** Single spawn chokepoint: resolves the window's stable id (recovered from
   *  a restored URL, else minted `<appId|class>-<n>`), threads it into the
   *  spawn URL as `?win=` (state-in-URL — the renderer reads its own identity,
   *  and it survives reload/restore for free), and tracks the window. Refuses
   *  once quitting: a window opened then would outlive the teardown. */
  private spawn(desc: WindowDescriptor): ManagedWindow | null {
    if (this.quitting) return null;
    let windowId = desc.windowId ?? windowIdOf(desc.url) ?? windowIdOf(desc.search);
    if (!windowId) {
      const base = desc.appId ?? desc.class;
      const live = new Set(this.windows().map((w) => w.windowId));
      do {
        windowId = `${base}-${++this.idCounter}`;
      } while (live.has(windowId));
    }
    // ALWAYS stamp the id into `search`: the packaged-build entry path loads
    // `entry + search` (a restored `url` is only honored on the dev origin —
    // see main.ts `entryURL`), so `search` is the one slot that carries the id
    // in every mode. Idempotent when the restored URL already carried it.
    const params = new URLSearchParams(desc.search ?? "");
    if (desc.owner?.windowId) params.set("owner", desc.owner.windowId);
    params.set(WINDOW_ID_PARAM, windowId);
    return this.track(
      this.deps.spawn({ ...desc, search: "?" + params.toString(), windowId }),
    );
  }

  /** Open-or-focus a non-app window. The class row decides its identity: a
   *  singleton class keys by class, others by `WINDOWS[cls].key(params)`; with
   *  neither, every call spawns. Params ride the URL. Null when the key's
   *  required params are missing or the app is quitting. */
  open(cls: Exclude<WindowClass, "app">, params: WindowParams = {}, opts: OpenOptions = {}): ManagedWindow | null {
    const key = keyFor(cls, params);
    if (key === null) return null;
    const existing = key === undefined ? undefined : this.windows().find((w) => w.class === cls && w.key === key);
    if (existing) {
      this.focus(existing);
      return existing;
    }
    const query = new URLSearchParams(params).toString();
    return this.spawn({ class: cls, entry: entryFor(cls), key, search: query ? `?${query}` : undefined, ...opts });
  }

  /** Close the keyed window if it is open, otherwise open it. */
  toggle(cls: Exclude<WindowClass, "app">, params: WindowParams, opts: OpenOptions = {}): ManagedWindow | null {
    const key = keyFor(cls, params);
    const existing = key ? this.windows().find((w) => w.class === cls && w.key === key) : undefined;
    if (!existing) return this.open(cls, params, opts);
    existing.close();
    return null;
  }

  /** Open (or switch to) an app window: the exclusivity path. Settles once the switch
   *  is complete or refused, and never rejects. */
  openApp(appId: string, opts: { by?: Opener; bounds?: WindowBounds; url?: string } = {}): Promise<{ window: ManagedWindow } | { refused: OpenRefusal }> {
    const run = this.switching.then(() => this.openAppInner(appId, opts)).catch((error: Error) =>
      ({ refused: { code: error instanceof NotClosed ? "not_closed" as const : "failed" as const, reason: error.message } }))
      .then((answer) => {
        if ("refused" in answer && answer.refused !== ENDING && opts.by !== "agent")
          this.deps.notifyRefusal(answer.refused.reason, answer.refused.code === "busy");
        return answer;
      });
    this.switching = run.then(() => {});
    return run;
  }

  /** Drain and replace the exact requesting app with a fresh window and
   *  instance (reset, or reopen after its instance died). A preference clear
   *  runs in the gap between disposing its writers and starting the replacement. */
  replaceApp(
    owner: ManagedWindow,
    clearAfterClose?: (writers: readonly ManagedWindow[]) => Promise<void>,
  ): Promise<void> {
    const run = this.switching.then(async () => {
      const appId = owner.appId;
      const preferences = appId ? appById(appId)?.preferences : undefined;
      if (!appId || this.quitting || this.appWindow() !== owner)
        throw new Error("The requesting sub-app is no longer active.");

      this.inSwitch = true;
      const display = displayStateOf(owner);
      let resetLocal = false;
      try {
        const ended = await this.deps.endCurrent();
        if (!ended.ok) throw new Error(ended.reason ?? "The sub-app is busy.");
        if (this.quitting) return;
        const writers = [
          owner,
          ...this.childrenOf(owner).filter((child) => WINDOWS[child.class].onOwnerClose === "cascade"),
        ];
        await this.close(owner);
        if (clearAfterClose) {
          await clearAfterClose(writers);
          resetLocal = !!preferences?.localStoragePrefixes?.length;
        }
      } finally {
        this.inSwitch = false;
        // Restore the app on a disk error as well, with a fresh instance. The
        // old renderer is already gone and cannot display the reset error.
        if (!this.quitting && owner.isDestroyed()) {
          this.spawn({
            class: "app",
            appId,
            entry: entryFor("app", appId),
            ...display,
            resetLocalPreferences: resetLocal ? true : undefined,
          });
        }
      }
    });
    this.switching = run.catch(() => {});
    return run;
  }

  private async openAppInner(
    appId: string,
    opts: { bounds?: WindowBounds; url?: string },
  ): Promise<{ window: ManagedWindow } | { refused: OpenRefusal }> {
    const current = this.appWindow();
    if (current?.appId === appId && !current.isClosing?.()) {
      this.focus(current);
      return { window: current };
    }
    this.inSwitch = true;
    try {
      const holders = [...this.byClass("app"), ...this.byClass("welcome")];
      // Switch inheritance: the new window lands on the same bounds and
      // full-screen/maximized state as the window it replaces (welcome→app
      // and app→app alike). Captured BEFORE close; explicit opts (manifest
      // restore) still win.
      const from = holders.find((w) => !w.isDestroyed());
      const inherit = from ? displayStateOf(from) : undefined;
      // A closing window takes its app along: that app is waited for, not asked.
      for (const w of holders) if (w.isClosing?.()) await this.close(w);
      if (holders.length > 0) {
        // Asked before its window closes: a busy app must be able to stay.
        const ended = await this.deps.endCurrent();
        if (!ended.ok) {
          if (current) this.focus(current);
          return { refused: { code: "busy", reason: ended.reason ?? "session busy" } };
        }
        if (this.quitting) return { refused: ENDING };
        for (const w of holders) if (!w.isDestroyed()) w.close();
      }
      const window = this.spawn({
        class: "app",
        appId,
        entry: entryFor("app", appId),
        bounds: opts.bounds ?? inherit?.bounds,
        fullscreen: inherit?.fullscreen,
        maximized: inherit?.maximized,
        url: opts.url,
      });
      return window ? { window } : { refused: ENDING };
    } finally {
      this.inSwitch = false;
    }
  }

  /** Snapshot every open window for the dev restart manifest. */
  collectManifest(): WindowManifest {
    return {
      version: 1,
      windows: this.windows().map((w) => ({
        class: w.class,
        appId: w.appId,
        url: w.getURL(),
        bounds: w.getBounds(),
      })),
    };
  }

  /** Spawn a restore plan (already validated by `planFromManifest`). */
  async restore(plan: ManifestWindow[]): Promise<void> {
    for (const w of plan) {
      const opts = { bounds: w.bounds, url: w.url };
      if (w.class !== "app") this.open(w.class, paramsOf(w.url), opts);
      else if (w.appId) await this.openApp(w.appId, opts);
    }
  }
}
