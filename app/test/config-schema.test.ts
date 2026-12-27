// Drift guard for the extracted config SCHEMA (@lib/config-schema) — the Vue-free
// single source of truth for the shared `["config"]` document's path, value
// unions, defaults, and clamp bounds. It exists so orchestrator readers
// (`@orchestrator/record-compression`) can agree with the
// renderer `@lib/config` WITHOUT importing Vue. This test pins that the renderer defaults are built from the SAME schema
// constants the readers import, so manual "keep in sync" hand-mirroring can
// never silently drift back.

import { describe, expect, it, vi } from "vitest";
import {
  APP_CONFIG_PATH,
  DEFAULT_RECORD_COMPRESSION,
  RECORD_COMPRESSIONS,
  coerceRecordCompression,
  coerceScanLaps,
  DEFAULT_PROFILER_HOVER_CARD_MODE,
  PROFILER_HOVER_CARD_MODES,
  coerceProfilerHoverCardMode,
} from "@lib/config-schema";

// `@lib/config` pulls the renderer `Store` client, which touches `window` at
// load — stub it (same as anaglyph.test.ts); only the pure defaults are read.
vi.mock("@lib/store", () => ({ default: class {} }));
import {
  APP_CONFIG_DEFAULTS,
  APP_CONFIG_PATH as CONFIG_PATH_REEXPORT,
} from "@lib/config";

describe("config-schema ↔ @lib/config defaults", () => {
  it("declares the shared doc path once and re-exports it from @lib/config", () => {
    expect(APP_CONFIG_PATH).toEqual(["config"]);
    // `@lib/config` re-exports the SAME path (single definition).
    expect(CONFIG_PATH_REEXPORT).toBe(APP_CONFIG_PATH);
  });

  it("builds the renderer defaults from the schema constants (no drift)", () => {
    expect(APP_CONFIG_DEFAULTS.record_compression).toBe(DEFAULT_RECORD_COMPRESSION);
    expect(APP_CONFIG_DEFAULTS.scan_laps).toBe("repeated");
    expect(APP_CONFIG_DEFAULTS.profiler_hover_card).toBe(DEFAULT_PROFILER_HOVER_CARD_MODE);
  });

  it("keeps a chosen lap mode, and repeats laps when none is known", () => {
    expect(["streamed", "repeated", undefined, "other"].map(coerceScanLaps)).toEqual(["streamed", "repeated", "repeated", "repeated"]);
  });

  it("pins the record-compression union", () => {
    expect(RECORD_COMPRESSIONS).toEqual(["none", "zlib"]);
    expect(DEFAULT_RECORD_COMPRESSION).toBe("none");
  });

  it("coerces untrusted record-compression values to the union", () => {
    expect(coerceRecordCompression("zlib")).toBe("zlib");
    expect(coerceRecordCompression("none")).toBe("none");
    expect(coerceRecordCompression("gzip")).toBe("none");
    expect(coerceRecordCompression(undefined)).toBe("none");
    expect(coerceRecordCompression(42)).toBe("none");
  });

  it("pins the profiler hover-card union + coerces untrusted values", () => {
    expect(PROFILER_HOVER_CARD_MODES).toEqual(["follow", "corner"]);
    expect(DEFAULT_PROFILER_HOVER_CARD_MODE).toBe("follow");
    expect(coerceProfilerHoverCardMode("corner")).toBe("corner");
    expect(coerceProfilerHoverCardMode("follow")).toBe("follow");
    expect(coerceProfilerHoverCardMode("elsewhere")).toBe("follow");
    expect(coerceProfilerHoverCardMode(undefined)).toBe("follow");
    expect(coerceProfilerHoverCardMode(7)).toBe("follow");
  });
});
