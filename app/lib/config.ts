// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, zhangyuxuan@ufl.edu
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
import { computed, type WritableComputedRef } from "vue";
import Store from "./store.js";
import { useDefaults } from "./util/index.js";
import { DEFAULT_TELECANVAS_PORT, type TeleCanvasMode } from "./telecanvas.js";
import {
  DEFAULT_ANAGLYPH_STYLE,
  type AnaglyphStyle,
} from "../../docs/schema/anaglyph.js";
import {
  APP_CONFIG_PATH,
  DEFAULT_FOVEA_SYNC,
  DEFAULT_PROFILER_HOVER_CARD_MODE,
  DEFAULT_PROJECTION_AUTO_CLOSE,
  DEFAULT_RECORD_COMPRESSION,
  DEFAULT_SCAN_LAPS,
  DEFAULT_UPDATE_CHECK,
  type ProfilerHoverCardMode,
  type RecordCompression,
  type ScanLaps,
} from "./config-schema.js";

// The cross-process config SCHEMA — doc path, value unions, defaults, clamp
// bounds — now lives in the Vue-free `./config-schema` so the orchestrator
// readers can share it without importing this Vue-touching module.
// Re-exported here so existing `@lib/config` consumers keep the same import
// surface.
export { APP_CONFIG_PATH };
export type { RecordCompression };

export interface AppConfig {
  // ---- TeleCanvas (standalone dual-mode module) ------------------------
  // The display the projection goes to: `client` (default), the TeleCanvas server at
  // `tele_canvas_url`, empty = off; `page`, a TeleCanvas page that connects to the app's
  // connector; `host`, the app's own server on `tele_canvas_port`.
  tele_canvas_mode?: TeleCanvasMode;
  tele_canvas_url?: string;
  tele_canvas_port: number;
  // ---- Capture / recording destinations --------------------------------
  // Preferred base for a new sub-app run directory. Absent/empty = auto
  // (external volume if mounted, else ~/Downloads).
  default_save_dir?: string;
  // Recording compression method (default "none"). Read at RECORDING START by
  // the orchestrator recording facilities (store-hub, same pattern as the
  // calibrate-extrinsic marker sizes) → applies to recordings STARTED after the
  // change; running recordings keep the method they started with. "none" =
  // today's raw uncompressed streams for every app. "zlib" = the generic
  // recording facility (@orchestrator/raw-recording — disparity-scope + the four
  // calibrate wizards) routes ALL its raw streams through the per-frame zlib
  // CompressStream brick (the recorder consumes the `/zlib` sibling); multi-fovea
  // keeps its own composition and its per-stream toggles gate WHICH streams use
  // this method (disabled under "none"). On-disk contract unchanged: compressed
  // streams carry the `/zlib` pixelFormat suffix, so the viewer/pyfcap decode is
  // untouched. NOTE (verify on hardware): lossless zlib may not hold full-rate
  // 12p on all three cameras — drops attribute honestly in the RecordButton hover.
  record_compression?: RecordCompression;
  // ---- Camera layout / calibration geometry ----------------------------
  // Calibration marker geometry — LIVE-driving: calibrate-extrinsic and
  // calibrate-drift bind their marker-size / ratio sliders to this same
  // document, so a config-window edit reflects in an open calibrate window
  // immediately (store-hub broadcast), and vice-versa.
  cal_marker_size_mm: number;
  cal_marker_ratio: number;
  // Anaglyph style — the left-eye/right-eye color
  // arrangement for EVERY anaglyph surface: the disparity-scope center "Anaglyph"
  // view AND the standalone viewer's 3D mode. Written as "<left><right>": R = red,
  // B = blue, C = cyan. Default "RC" = the historical red-left / cyan-right. The
  // style→channel mapping is the shared `docs/schema/anaglyph` table (one source
  // of truth for the cards and the frame surface's mix stage). Applies LIVE: each
  // view redraws with it.
  anaglyph_style?: AnaglyphStyle;
  // ---- Viewer video export ---------------------------------------------
  // Global PARALLEL-export toggle. false (default) = new exports QUEUE and
  // dispatch after the current one finishes; true = run concurrently. Persisted
  // like every other viewer/app option; the viewer window pushes it to its
  // playback engine (the queue's dispatch policy) on change + at spawn.
  export_parallel?: boolean;
  // ---- Projection split view -------------------------------------------
  // Auto-close a projection window when ALL its panes have TERMINATED (their
  // sources didn't reappear within the rebind grace, ~10 s). Default TRUE.
  // A pane frozen by a mere app-switch handoff rebinds and never counts, so a
  // default-on auto-close doesn't erase projections on every switch — only a
  // window whose every source is truly gone closes itself.
  projection_auto_close?: boolean;
  // ---- Profiler node graph ---------------------------------------------
  // Hover-detail card behavior for the profiler's pipeline graph. "follow"
  // (default) — the card tracks the cursor, quadrant-flipped so it never
  // overflows the graph container. "corner" — the card snaps to a container
  // corner that does not cover the hovered node/edge. Renderer-only; the
  // profiler window (its own BrowserWindow) reads it live over this shared doc.
  profiler_hover_card?: ProfilerHoverCardMode;
  // ---- Camera controls -------------------------------------------------
  // Whether an exposure or gain edit in the menu of one fovea's tile sets both fovea
  // cameras. Default TRUE. Set in that menu; the orchestrator reads it for each edit.
  fovea_sync?: boolean;
  // ---- Mirror motion ---------------------------------------------------
  // Who plays the laps of a settled scan. Applies live, at a lap's end.
  scan_laps?: ScanLaps;
  // ---- Updates ---------------------------------------------------------
  // Look for a newer release on GitHub shortly after start and then daily.
  update_check?: boolean;
}

/** The declared defaults for every AppConfig key — exported so the values are
 *  assertable without a live store (the config window / consumers read them
 *  through the `useDefaults` proxy below). */
export const APP_CONFIG_DEFAULTS: Readonly<AppConfig> = {
  tele_canvas_mode: "client",
  tele_canvas_url: "",
  tele_canvas_port: DEFAULT_TELECANVAS_PORT,
  default_save_dir: "",
  record_compression: DEFAULT_RECORD_COMPRESSION,
  cal_marker_size_mm: 60.0,
  cal_marker_ratio: 1.0,
  anaglyph_style: DEFAULT_ANAGLYPH_STYLE,
  export_parallel: false,
  projection_auto_close: DEFAULT_PROJECTION_AUTO_CLOSE,
  profiler_hover_card: DEFAULT_PROFILER_HOVER_CARD_MODE,
  fovea_sync: DEFAULT_FOVEA_SYNC,
  scan_laps: DEFAULT_SCAN_LAPS,
  update_check: DEFAULT_UPDATE_CHECK,
};

export async function useAppConfig() {
  return useDefaults<AppConfig>(await Store.open<AppConfig>("config"), APP_CONFIG_DEFAULTS);
}

/**
 * Live, writable ref to ONE app-config key — the "special computed ref" that
 * makes config edits apply across windows without a restart.
 *
 * It is a thin `computed` over the SAME reactive `["config"]` document every
 * other consumer already reads through `useAppConfig()` (`Store.open("config")`
 * is cached per renderer + backed by MAIN, the single config authority —
 * config-store-main-authority.md). Writing the ref mutates that document, which
 * queues a key-level PATCH to main; main persists it and broadcasts the merged
 * value to every OTHER window (and orchestrator instance), whose `Store` client
 * applies it onto its own copy in place. So:
 *   - a write here updates consumers in this AND other windows live, and
 *   - a write elsewhere (e.g. calibrate-extrinsic's marker slider, which
 *     v-models the same document) flows back into this ref for free.
 *
 * Defaults come from `useAppConfig()`'s `useDefaults` proxy, so reading a key
 * the document has never stored returns the declared default rather than
 * `undefined`; writing then persists an explicit value.
 */
export async function useConfigRef<K extends keyof AppConfig>(
  key: K,
): Promise<WritableComputedRef<AppConfig[K]>> {
  const config = await useAppConfig();
  return configRef(config, key);
}

/**
 * The pure core of `useConfigRef`, split out so it is unit-testable with any
 * reactive `AppConfig`-shaped object (no orchestrator connection needed). A
 * writable `computed` reads/writes `config[key]` directly — because `config`
 * is reactive, two refs over the same object (and any template depending on it)
 * stay in lockstep, which is exactly the in-window half of cross-window apply.
 */
export function configRef<T extends Record<string, any>, K extends keyof T>(
  config: T,
  key: K,
): WritableComputedRef<T[K]> {
  return computed<T[K]>({
    get() {
      return config[key];
    },
    set(value) {
      config[key] = value;
    },
  });
}
