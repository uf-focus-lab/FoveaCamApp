// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// SINGLE SOURCE OF TRUTH for the shared ["config"] document's cross-process schema —
// the doc path, value unions, defaults, and clamp bounds both the renderer (@lib/config,
// Vue-bound) and the Vue-free orchestrator readers must agree on. Exists because
// @lib/config imports Vue, so a session-reachable reader can't pull it in. Vue-free AND
// Node-free (types + plain data, zero imports) so any process can load it.
// spec: docs/spec/orchestration/store.md#config-schema

/** The shared app-config document path. Every reader (renderer `useAppConfig`,
 *  each orchestrator store-hub reader) targets this ONE document, so a Settings
 *  edit and a module drawer edit hit the same doc and broadcast to each other. */
export const APP_CONFIG_PATH: string[] = ["config"];

// --- record compression (RECORDING START; @orchestrator/record-compression) ---

/** The recording-compression methods (extensible union — more may come,
 *  none besides zlib now). "none" = raw uncompressed streams; "zlib" = per-frame
 *  zlib CompressStream (recorder consumes the `/zlib` sibling). */
export const RECORD_COMPRESSIONS = ["none", "zlib"] as const;

/** Recording compression method. Consumed at RECORDING START by the orchestrator
 *  recording facilities; applies to recordings STARTED after a change. */
export type RecordCompression = (typeof RECORD_COMPRESSIONS)[number];

/** Default compression = today's raw uncompressed behavior for every app. */
export const DEFAULT_RECORD_COMPRESSION: RecordCompression = "none";

/** Coerce an untrusted value (config read, wire) to a valid method, falling back
 *  to {@link DEFAULT_RECORD_COMPRESSION}. Shared so the renderer and the
 *  orchestrator validate identically. */
export function coerceRecordCompression(value: unknown): RecordCompression {
  return value === "zlib" ? "zlib" : "none";
}

/** Auto-close a projection window when ALL panes have terminated
 *  (renderer-only consumer). */
export const DEFAULT_PROJECTION_AUTO_CLOSE = true;

/** Whether a tile-menu edit of one fovea camera sets both. */
export const DEFAULT_FOVEA_SYNC = true;

/** Look for a newer release on GitHub daily (read by MAIN, packaged app only). */
export const DEFAULT_UPDATE_CHECK = true;

// --- laps of a settled scan (@orchestrator/scan-laps → core/Motion `Laps`) ---

/** Whether the planner sends every lap of a settled scan, or the controller
 *  repeats the first one. */
export type ScanLaps = "streamed" | "repeated";

export const DEFAULT_SCAN_LAPS: ScanLaps = "repeated";

export function coerceScanLaps(value: unknown): ScanLaps {
  return value === "streamed" || value === "repeated" ? value : DEFAULT_SCAN_LAPS;
}

// --- profiler hover-card mode (GLOBAL; renderer-only, profiler graph panel) ---
// The profiler node graph's hover-detail card behavior.

/** The profiler hover-card behaviors (extensible union). "follow" = the
 *  card follows the cursor (quadrant-flipped to stay in view); "corner" = the
 *  card snaps to a container corner that does not cover the hovered element. */
export const PROFILER_HOVER_CARD_MODES = ["follow", "corner"] as const;

/** Profiler hover-card mode. Read LIVE by the profiler graph panel over the
 *  shared config doc (same broadcast path as every other entry). */
export type ProfilerHoverCardMode = (typeof PROFILER_HOVER_CARD_MODES)[number];

/** Default hover-card mode = "follow" (the cursor-tracking behavior). */
export const DEFAULT_PROFILER_HOVER_CARD_MODE: ProfilerHoverCardMode = "follow";

/** Coerce an untrusted value (config read, wire) to a valid mode, falling back
 *  to {@link DEFAULT_PROFILER_HOVER_CARD_MODE}. */
export function coerceProfilerHoverCardMode(value: unknown): ProfilerHoverCardMode {
  return value === "corner" ? "corner" : "follow";
}
