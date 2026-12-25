// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { PreloadKind, WindowSpec } from "@lib/windows";

/** What a window's page can reach. spec: docs/spec/application/windows.md#page-policy */
export const isolationOf = (spec: WindowSpec, preload: Record<PreloadKind, string>): Electron.WebPreferences => ({
  preload: preload[spec.preload],
  nodeIntegration: false,
  contextIsolation: true,
  // For the surface worker, which the preload creates; a page can create none.
  nodeIntegrationInWorker: spec.preload === "renderer",
  sandbox: spec.sandbox,
});
