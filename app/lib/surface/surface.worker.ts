// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// A window's surface worker: the only code of a window that loads the ring reader.
// It must never load anything else native. spec: docs/spec/orchestration/frame-surface.md
import { SurfaceEngine } from "./engine.js";
import type { ToSurface } from "./protocol.js";
import { create2dRenderer, createGlRenderer } from "./renderer.js";
import { serveRingReads, type ReaderAddon } from "./ring-reader.js";

/** Present in windows whose workers have Node. */
declare const require: ((path: string) => unknown) | undefined;

let reader: ReaderAddon | null = null;
let engine: SurfaceEngine | undefined;

addEventListener("message", ({ data: message }: MessageEvent<ToSurface>) => {
  if (message.t === "start") {
    if (message.reader && typeof require === "function") reader = require(message.reader) as ReaderAddon;
    engine = new SurfaceEngine({
      post: (reply, transfer = []) => postMessage(reply, { transfer }),
      reader: () => reader,
      webgl: createGlRenderer,
      cpu: create2dRenderer,
      now: () => performance.now(),
      requestFrame: (run) => void requestAnimationFrame(run),
    });
  } else if (message.t === "port") {
    if (reader) serveRingReads(reader, message.port);
  } else engine?.handle(message);
});
