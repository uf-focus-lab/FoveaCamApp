// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Creates the window's one surface worker, before the document has a security policy:
// afterwards the window can create no worker at all. A page only gets a port to it.
// spec: docs/spec/orchestration/frame-surface.md#isolation
import { SURFACE_DOWN, SURFACE_PORT, type SurfaceBoot } from "@lib/surface/protocol";

/** One file, as built: a module's imports would be checked against the page's policy (vite.config.ts). */
const DEV_WORKER = "/@worker/lib/surface/surface.worker.ts";
const WORKER = "../workers/surface.worker.js";

/** Returns how to tell the worker of a ring that this window may read. */
export function installSurface(boot: SurfaceBoot = {}): ((ring: string) => void) | undefined {
  // The empty document a window has before its page.
  if (location.protocol === "about:") return;
  const worker = new Worker(new URL(location.protocol === "file:" ? WORKER : DEV_WORKER, location.href));
  worker.postMessage(boot);
  worker.onerror = ({ message }) => window.postMessage({ t: SURFACE_DOWN, message: message || "did not load" }, "*");
  window.addEventListener("message", ({ source, data, ports: [port] }) => {
    if (source === window && data === SURFACE_PORT && port) worker.postMessage(null, [port]);
  });
  return (granted) => worker.postMessage({ granted } satisfies SurfaceBoot);
}
