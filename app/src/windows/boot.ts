// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Shared per-window boot glue for the multi-entry renderer build. Each entry HTML's script calls
// `bootWindow()` with its root component — global listeners that every
// window class wants live here, once, instead of per-entry copies.

import { createApp, type Component } from "vue";
import { demoChromeMode } from "../ui/window-chrome";
import "../index.css";

export function bootWindow(
  root: Component,
  rootProps?: Record<string, unknown>,
  options?: { demoChrome?: "toolbar" | "content" },
): void {
  const app = createApp(root, rootProps);
  if (options?.demoChrome) app.provide(demoChromeMode, options.demoChrome);
  app.mount("#app");

  document.addEventListener("contextmenu", (e) => e.preventDefault());

  // Prevent global zooming on macOS (ported from the legacy src/index.ts).
  document.addEventListener(
    "wheel",
    (e: WheelEvent) => {
      if (e.metaKey || e.ctrlKey) e.preventDefault();
    },
    { passive: false },
  );
}
