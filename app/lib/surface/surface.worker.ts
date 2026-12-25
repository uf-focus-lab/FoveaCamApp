// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// A window's surface worker: the only code of a window that loads the ring reader.
// The preload creates it and names the reader; the page only has a port to it.
// It must never load anything else native. spec: docs/spec/orchestration/frame-surface.md
import { ARRIVAL_MS, SurfaceEngine } from "./engine.js";
import { HELPERS } from "./helpers.js";
import type { FromSurface, SurfaceBoot, ToSurface } from "./protocol.js";
import { createGlRenderer } from "./renderer.js";
import { RingGrants } from "./ring-grants.js";
import { serveRingReads, type ReaderAddon } from "./ring-reader.js";

/** Present in windows whose workers have Node. */
declare const require: ((path: string) => unknown) | undefined;

const grants = new RingGrants();
let reader: ReaderAddon | null = null;
let page: MessagePort | undefined;
let engine: SurfaceEngine | undefined;
const helpers = new Map<number, Worker>();

const post = (message: FromSurface, transfer: Transferable[] = []) => page?.postMessage(message, transfer);

function endHelper(id: number): void {
  helpers.get(id)?.terminate();
  helpers.delete(id);
}

// A timer set from a timer waits 4 ms at least; one set from a message does not.
const turn = new MessageChannel();
let due: () => void = () => {};
turn.port1.onmessage = () => setTimeout(() => due(), ARRIVAL_MS);
const soon = (run: () => void): void => {
  due = run;
  turn.port2.postMessage(null);
};

/** Everything of the page's previous port ends with it. */
function connect(port: MessagePort): void {
  engine?.stop();
  for (const id of helpers.keys()) endHelper(id);
  page = port;
  engine = new SurfaceEngine({
    post,
    reader: () => reader,
    webgl: createGlRenderer,
    now: () => performance.now(),
    requestFrame: (run) => void requestAnimationFrame(run),
    soon,
  });
  const take = grants.gate<ToSurface>((message) => (message.t === "ring" && reader ? message.ring.shmName : undefined), receive);
  port.onmessage = ({ data }: MessageEvent<ToSurface>) => take(data);
}

function receive(message: ToSurface): void {
  if (message.t === "port") {
    if (reader) serveRingReads(reader, message.port, grants);
  } else if (message.t === "helper") {
    const { id, name, port } = message;
    const helper = new HELPERS[name]();
    helpers.set(id, helper);
    helper.onerror = (event) => {
      event.preventDefault();
      post({ t: "helper-error", id, message: event.message });
    };
    helper.postMessage(null, [port]);
  } else if (message.t === "helper-end") endHelper(message.id);
  else engine?.handle(message);
}

addEventListener("message", ({ data, ports: [port] }: MessageEvent<SurfaceBoot | null>) => {
  if (port) connect(port);
  else if (data?.granted) grants.grant(data.granted);
  else if (data?.reader && typeof require === "function") reader = grants.reader(require(data.reader) as ReaderAddon);
});
addEventListener("error", (event) => {
  if (!page) return;
  event.preventDefault();
  post({ t: "down", message: event.message });
});
