// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Creates the window's one surface worker, before the document has a security policy:
// afterwards the window can create no worker at all. A page only gets a port to it.
// spec: docs/spec/orchestration/frame-surface.md#isolation
import { SURFACE_DOWN, SURFACE_PORT, type SurfaceBoot } from "@lib/surface/protocol";

const DEV_WORKER = "/lib/surface/surface.worker.ts?worker_file&type=module";
const WORKER = "../workers/surface.worker.js";

export function installSurface(boot: SurfaceBoot = {}) {
  // The empty document a window has before its page.
  if (location.protocol === "about:") return;
  const bundled = location.protocol === "file:";
  const worker = new Worker(new URL(bundled ? WORKER : DEV_WORKER, location.href), { type: bundled ? "classic" : "module" });
  worker.postMessage(boot);
  worker.onerror = ({ message }) => window.postMessage({ t: SURFACE_DOWN, message: message || "did not load" }, "*");
  window.addEventListener("message", ({ source, data, ports: [port] }) => {
    if (source === window && data === SURFACE_PORT && port) worker.postMessage(null, [port]);
  });
}
