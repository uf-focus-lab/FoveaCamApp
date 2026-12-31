// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Window/app catalog — the single source of truth for the multi-window foundation,
// imported by the renderer, Electron main, vite.config.ts, and the window-manager
// tests. Must stay Vue-free and Node-free (pure data + string helpers). Window classes:
// welcome, app (exclusive), profiler, projection, viewer — taxonomy + exclusivity /
// welcome-count / lifecycle rules in the spec.
// spec: docs/spec/orchestration/orchestrator-runtime.md#windows

/** Of the bar the page draws and of the system's controls over it. */
export const TITLE_BAR_HEIGHT = 32;

export type WindowClass =
  | "welcome"
  | "app"
  | "profiler"
  | "projection"
  | "viewer"
  | "debug"
  | "config"
  | "telecanvas"
  | "connector";

/** A window's URL query params. */
export type WindowParams = Record<string, string>;

/** Query-string key carrying a window's stable instance id:
 *  minted by the window manager at spawn (`<appId|class>-<n>`, unique among
 *  live windows), read renderer-side via `@lib/url-state`'s `windowId()`.
 *  Riding the URL makes it stable across reloads and manifest restores (the
 *  manifest persists the full landing URL). The composition protocol keys
 *  `win/<windowId>/...` node namespaces + close-teardown on it. */
export const WINDOW_ID_PARAM = "win";

export function isDecoderInspectorWindow(session: string | null, kind: string | null): boolean {
  return session === "mirror-link" && (kind === "decoder-left" || kind === "decoder-right");
}

/** Renderer viewport dimensions in CSS pixels, including the toolbar in both heights. */
export type DecoderInspectorLayout = {
  snapshotId: number;
  preferredWidth: number;
  viewportWidth: number;
  height: number;
  minimumHeight: number;
};

/** URL query keys pinning a profiler window to ONE orchestrator instance:
 *  the instance id it profiles into (`instance`) and that instance's human
 *  session name / app id (`session`, e.g. `manual-control`). Stamped at open by
 *  `WindowManager.openProfiler`, read renderer-side for the title bar + the
 *  connect broker's fail-closed routing. Immutable for the window's life — a
 *  profiler NEVER re-binds to a newer instance. */
export const PROFILER_INSTANCE_PARAM = "instance";
export const PROFILER_SESSION_PARAM = "session";

export interface AppMeta {
  /** Stable id — module directory name; also the entry HTML basename. */
  id: string;
  /** Human-readable window/launcher title. */
  title: string;
  /** What it is for, then what it needs: the launcher's tooltip. */
  about: string;
  /** Orchestrator session name this app activates (drain target). */
  session: string | null;
  /** An offline tool with no camera, controller, or TeleCanvas connection. */
  offline?: true;
  /** Launcher grouping: Applications / Calibration / Utilities. */
  group: "application" | "calibration" | "utility";
  /** Dev-only app (excluded from production launcher + registry). */
  dev?: true;
  /** This app owns a `debug`-class sub-window (Debugger.vue) — AppWindow shows
   *  a title-bar toggle for it. Value = the tooltip label for the toggle. */
  debugWindow?: string;
  /** The smallest window that shows all of it, where that is larger than the class's minimum. */
  smallest?: { minWidth: number; minHeight: number };
  /** The size it opens at, where its content does not fill the class's. */
  opens?: { width: number; height: number };
  /** Entire app-owned preference namespaces, including any legacy roots or prefixes. */
  preferences?: {
    storeNamespaces?: readonly (readonly string[])[];
    localStoragePrefixes?: readonly string[];
    /** What they hold, in the operator's words. */
    names: string;
  };
}

type AppSpec = Omit<AppMeta, "id">;

export const APP_REGISTRY = {
  // --- applications ---------------------------------------------------
  "disparity-scope": {
    title: "Disparity Scope",
    about: "Keep both foveas on a target and read its distance · needs a saved calibration",
    session: "disparity-scope",
    group: "application",
    smallest: { minWidth: 1060, minHeight: 720 },
    debugWindow: "Toggle template-match debugger",
  },
  "multi-fovea": {
    title: "Tracking - Multi",
    about: "Visit several targets in turn, still or moving · needs a saved calibration",
    session: "multi-fovea",
    group: "application",
    smallest: { minWidth: 1000, minHeight: 720 },
  },
  "manual-control": {
    title: "Manual Control",
    about: "Aim both foveas by hand, capture and record · needs a saved calibration",
    session: "manual-control",
    group: "application",
    preferences: { localStoragePrefixes: ["manual-control."], names: "the set points" },
  },
  "mirror-link": {
    title: "MirrorLink",
    about: "Sweep both foveas over a blinking light and decode it · needs a saved calibration",
    session: "mirror-link",
    group: "application",
    smallest: { minWidth: 1100, minHeight: 720 },
    preferences: { storeNamespaces: [["mirror-link"]], names: "scan, gain, display, decoder and vergence settings" },
  },
  "single-capture": {
    title: "Single Capture",
    about: "Watch one camera · needs any one camera",
    session: "liveview",
    group: "application",
  },
  playground: {
    title: "Playground",
    about: "Marker geometry for developers · needs nothing",
    session: null,
    group: "application",
    dev: true,
  },
  // --- calibration ------------------------------------------------------
  // Titles drop the "Calibrate" prefix — the GROUP heading says it (welcome
  // launcher + the Apps menu section).
  "calibrate-intrinsic": {
    title: "Intrinsic",
    about: "The lens of one camera: after a new camera or lens · needs a checkerboard or a marker",
    session: "calibrate-intrinsic",
    group: "calibration",
  },
  "calibrate-extrinsic": {
    title: "Extrinsic",
    about: "Full marker calibration of both mirrors: after a mirror moved · needs markers and the wide camera's Intrinsic",
    session: "calibrate-extrinsic",
    group: "calibration",
    smallest: { minWidth: 800, minHeight: 620 },
  },
  "calibrate-distortion": {
    title: "Distortion",
    about: "Check how both foveas line up with the wide picture; saves nothing · needs a marker and a saved calibration",
    session: "calibrate-distortion",
    group: "calibration",
  },
  "calibrate-drift": {
    title: "Drift",
    about: "Daily touch-up of a small offset · needs the scene or markers, and a saved calibration",
    session: "calibrate-drift",
    group: "calibration",
    smallest: { minWidth: 800, minHeight: 620 },
  },
  "calibrate-rig": {
    title: "Whole Rig",
    about: "The wide lens, both mirrors and the baseline in one run · needs a display and a saved calibration",
    session: "calibrate-rig",
    group: "calibration",
  },
  "calibrate-dynamics": {
    title: "Mirror Dynamics",
    about: "Timing of the mirrors: resonance and delay · needs a pulsed LED that stands still",
    session: "calibrate-dynamics",
    group: "calibration",
    // Below, the plots stand under each other and the Scan and Fit steps scroll.
    smallest: { minWidth: 1001, minHeight: 600 },
  },
  // --- utilities ------------------------------------------------------
  "manage-cameras": {
    title: "Manage Cameras",
    about: "Roles, frame rate and pixel format of the cameras · needs any one camera",
    session: "manage-cameras",
    group: "utility",
    opens: { width: 1200, height: 600 },
  },
} as const satisfies Record<string, AppSpec>;

export type AppId = keyof typeof APP_REGISTRY;

function appFromEntry(id: string, spec: AppSpec): AppMeta {
  return { id, ...spec };
}

export const APPS: readonly AppMeta[] = Object.entries(APP_REGISTRY).map(
  ([id, spec]) => appFromEntry(id, spec),
);

export function appById(id: string): AppMeta | undefined {
  const spec = APP_REGISTRY[id as AppId];
  return spec ? appFromEntry(id, spec) : undefined;
}

/** Preload bundle a window class loads — a pure key mapped to a concrete file
 *  main-side (main.ts's options adapter), so this module stays Node-free.
 *  `renderer` = bridge + surface worker with the ring reader (`sandbox: false`);
 *  `sandboxed` = the bridge alone; `viewer` = bridge + surface worker without a
 *  reader + playback engine port. */
export type PreloadKind = "renderer" | "sandboxed" | "viewer";

/** Constructor size + minimums for a window class — Electron-agnostic; main.ts
 *  merges these into `BrowserWindowConstructorOptions`. */
export interface WindowSizeSpec {
  width: number;
  height: number;
  minWidth?: number;
  minHeight?: number;
}

/**
 * One row of the window taxonomy — the single source of
 * truth every window consumer derives from: the renderer launcher, the main
 * window manager + its metadata→BrowserWindowOptions adapter, the manifest
 * restore planner, and the vite multi-entry build. Centralizing it means a new
 * window class can't silently miss an invariant (singleton status, exclusivity,
 * preload/sandbox mode, welcome-rule participation) across those files.
 */
export interface WindowSpec {
  /** Only ever one instance; a second open focuses the existing one (welcome,
   *  profiler). Distinct from `exclusive` — app is ≤ 1 via drain/switch. */
  singleton: boolean;
  /** Mutually exclusive over camera leases + the controller: at most one open,
   *  opening another drains then switches (app only). */
  exclusive: boolean;
  /** Participates in the welcome rule — welcome shows whenever zero of these
   *  are open (app only; utilities/projections/viewers don't count). */
  countsForWelcome: boolean;
  /** Open-or-focus identity from the window's params (undefined = required
   *  params missing). Without it a singleton keys by class and others always spawn. */
  key?(params: WindowParams): string | undefined;
  /** What happens to a window of this class when its `owner` window closes:
   *  `cascade` = close with the owner (the debug drawer); `survive` = stay
   *  open (projection/viewer keep their frozen last frame). Ownerless windows
   *  ignore this. */
  onOwnerClose: "cascade" | "survive";
  /** Static entry HTML (relative to the renderer root). App windows derive a
   *  per-id entry instead — see `entryFor`. */
  entry?: string;
  /** Frameless, placed under what opened it, closed when it loses the focus unless pinned. */
  popup?: true;
  preload: PreloadKind;
  sandbox: boolean;
  /** Base window title; app windows append the app's own title. */
  title: string;
  bounds: WindowSizeSpec;
  /** Where a `kind` of this class needs more than its minimum. */
  smallest?: Record<string, { minWidth: number; minHeight: number }>;
}

export const WINDOWS: Record<WindowClass, WindowSpec> = {
  welcome: {
    singleton: true,
    exclusive: false,
    countsForWelcome: false,
    onOwnerClose: "survive",
    entry: "windows/welcome.html",
    // Live annotated previews need the shm reader.
    preload: "renderer",
    sandbox: false,
    title: "FoveaCam Duo",
    bounds: { width: 1100, height: 720, minWidth: 800, minHeight: 560 },
  },
  app: {
    // ≤ 1 at a time via `exclusive` (drain/switch), not the singleton-focus path.
    singleton: false,
    exclusive: true,
    countsForWelcome: true,
    onOwnerClose: "survive",
    preload: "renderer",
    sandbox: false,
    title: "FoveaCam Duo",
    bounds: { width: 1200, height: 900, minWidth: 800, minHeight: 600 },
  },
  profiler: {
    // 0..N — one per orchestrator instance (not a singleton): a profiler pins to
    // the app instance alive when it was opened; opening the chart icon for the
    // same live instance re-focuses its existing profiler, a NEW app + a new
    // profiler is a second window (WindowManager.openProfiler keys by instance).
    singleton: false,
    exclusive: false,
    countsForWelcome: false,
    // SURVIVE: the profiler outlives its instance's death — it stays
    // open with its accumulated graphs/meters/logs frozen and inspectable, and
    // is NEVER re-attached to a newer instance.
    onOwnerClose: "survive",
    key: (p) => (p[PROFILER_INSTANCE_PARAM] ? `profiler:${p[PROFILER_INSTANCE_PARAM]}` : "profiler"),
    entry: "windows/profiler.html",
    // Sandboxed, bridge-only — no shm reader (stats over the bridge).
    preload: "sandboxed",
    sandbox: true,
    title: "FoveaCam Duo — Profiler",
    bounds: { width: 720, height: 800, minWidth: 720, minHeight: 480 },
  },
  projection: {
    singleton: false,
    exclusive: false,
    countsForWelcome: false,
    onOwnerClose: "survive",
    entry: "windows/projection.html",
    preload: "renderer",
    sandbox: false,
    title: "FoveaCam Duo — Projection",
    bounds: { width: 960, height: 640, minWidth: 320, minHeight: 240 },
  },
  viewer: {
    singleton: false,
    exclusive: false,
    countsForWelcome: false,
    onOwnerClose: "survive",
    key: (p) => p.path || undefined,
    entry: "windows/viewer.html",
    // Standalone playback: the dedicated viewer preload spawns the
    // in-window worker (MCAP read + decode) — no shm reader, no orchestrator.
    preload: "viewer",
    sandbox: false,
    title: "FoveaCam Duo — Viewer",
    bounds: { width: 1100, height: 760, minWidth: 640, minHeight: 420 },
  },
  debug: {
    // A module's own debugger sub-window (mounts the module's
    // `Debugger.vue` full-window; disparity-scope is its first real user — a
    // vertical stack of the match strip + per-side correlation heatmaps).
    // Owner-bound — closes with its opener app. Projection-style: renderer
    // preload (shm reader), observer (never drains/switches the app,
    // never counts for welcome).
    singleton: false,
    exclusive: false,
    countsForWelcome: false,
    onOwnerClose: "cascade",
    key: (p) => (p.session ? `debug:${p.session}:${p.kind ?? "debugger"}` : undefined),
    entry: "windows/debug.html",
    preload: "renderer",
    sandbox: false,
    title: "FoveaCam Duo — Debugger",
    bounds: { width: 1048, height: 640, minWidth: 480, minHeight: 320 },
    smallest: { capture: { minWidth: 480, minHeight: 440 } },
  },
  config: {
    // App-wide Settings window (Cmd+, / "Settings…" menu). SINGLETON like
    // welcome — a second open focuses the existing one. Not exclusive and not
    // counted for welcome (it's a utility overlay, never a hardware holder).
    singleton: true,
    exclusive: false,
    countsForWelcome: false,
    onOwnerClose: "survive",
    entry: "windows/config.html",
    preload: "sandboxed",
    sandbox: true,
    title: "FoveaCam Duo — Settings",
    bounds: { width: 760, height: 400, minWidth: 760, minHeight: 400 },
  },
  telecanvas: {
    // TeleCanvas window (standalone dual-mode module) — the live projection
    // preview + mode switch + client URL / host status. SINGLETON like config:
    // a second open focuses the existing one. Not exclusive, not counted for
    // welcome (a utility overlay, never a hardware holder).
    singleton: true,
    exclusive: false,
    countsForWelcome: false,
    onOwnerClose: "survive",
    entry: "windows/telecanvas.html",
    preload: "sandboxed",
    sandbox: true,
    title: "FoveaCam Duo — TeleCanvas",
    // As high as its 16:9 preview and one line need.
    bounds: { width: 720, height: 474, minWidth: 480, minHeight: 360 },
  },
  connector: {
    singleton: true,
    exclusive: false,
    countsForWelcome: false,
    onOwnerClose: "survive",
    entry: "windows/connector.html",
    preload: "sandboxed",
    sandbox: true,
    title: "FoveaCam Duo — Connector",
    popup: true,
    bounds: { width: 620, height: 520, minWidth: 560, minHeight: 480 },
  },
};

/**
 * Entry HTML path (relative to the vite root / renderer dist root) for a
 * window class. Every app gets its own entry URL + HTML;
 * the singleton/utility classes carry a static entry in `WINDOWS`.
 */
export function entryFor(cls: WindowClass, appId?: string): string {
  if (cls === "app") {
    const app = appId && appById(appId);
    if (!app) throw new Error(`Unknown app id: ${appId}`);
    return `windows/${app.id}.html`;
  }
  return WINDOWS[cls].entry!;
}

/** Every entry HTML the renderer build must emit (vite multi-entry input): the
 *  static class entries from `WINDOWS` plus one per app. */
export function allEntries(): Record<string, string> {
  const entries: Record<string, string> = {};
  for (const [cls, spec] of Object.entries(WINDOWS))
    if (spec.entry) entries[cls] = spec.entry;
  for (const id of Object.keys(APP_REGISTRY))
    entries[id] = `windows/${id}.html`;
  return entries;
}

/** Document (pre-mount OS) title for a generated entry HTML, keyed by the
 *  `allEntries()` key (window-class name for the static classes, app id for
 *  app windows). Consumed by the `foveaWindowEntries` vite plugin so the
 *  registry is the single source for titles too. The live TitleBar /
 *  BrowserWindow title governs once the Vue app mounts — this is only what the
 *  OS shows before boot. App titles derive from `APP_REGISTRY` uniformly. */
export function entryTitle(key: string): string {
  const cls = WINDOWS[key as WindowClass];
  if (cls?.entry) return cls.title;
  const app = appById(key);
  if (app) return `FoveaCam Duo — ${app.title}`;
  throw new Error(`Unknown window entry key: ${key}`);
}
