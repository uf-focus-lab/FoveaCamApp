// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// The session side of checker-page.mjs, in a worker of the page: both eyes' readouts at camera rate.
import { Channel, topic, type Endpoint, type SessionSubscription } from "@lib/orchestrator/protocol";
import type { CheckerReadout } from "@lib/checker-decoder";
import { mirrorLink } from "@modules/mirror-link/contract";
import { createCheckerReader } from "@orchestrator/checker-kernel";
import { ServerSession } from "@orchestrator/runtime";
import { RIG, rigChecker } from "./helpers/rig-checker";

const HZ = 50;
const { state: _, ...rest } = mirrorLink;
const contract = { ...rest, state: {} };
const reader = createCheckerReader();
const readouts: CheckerReadout[] = Array.from({ length: 6 }, (_, seq) =>
  reader.read(rigChecker(seq).image, { contextId: "L/a", trajectory: { scanAxis: { x: 0, y: 1 } } }, { originX: 0, originY: 0, seq, seqExact: String(seq) }));

self.onmessage = ({ data, ports: [port] }: MessageEvent) => {
  if (!port) {
    // Stops the decoder: the page is told, and its queue holds whatever it has not read.
    clearInterval(timer);
    session.telemetry({ checker: { L: null, R: null } } as never);
    return;
  }
  const endpoint: Endpoint = { post: message => port.postMessage(message), onMessage: cb => { port.onmessage = e => cb(e.data); } };
  const server = new Channel(endpoint);
  session.attach(server);
  server.on(topic.subscribe, ({ passive, scope }: SessionSubscription) => session.subscribeScope(server, passive ?? false, scope));
  void data;
  let seq = 0, shares = 0;
  const checker: Record<"L" | "R", CheckerReadout | null> = { L: null, R: null };
  timer = setInterval(() => {
    const side = seq % 2 ? "R" : "L", base = readouts[seq % readouts.length]!;
    checker[side] = { ...base, source: { ...base.source, seq: ++seq } };
    session.telemetry({ checker: { ...checker }, scan_preparing: seq % 4 < 2 } as never);
    // The exposed share changes ten times a second, sent with the time in `hz`.
    if (seq % 10 === 0) session.telemetry({ scan_eyes: { L: { valid_fraction: ++shares % 100 / 100, hz: performance.timeOrigin + performance.now() }, R: null } } as never);
  }, 1000 / HZ / 2);
};
let timer: ReturnType<typeof setInterval>;
const session = new ServerSession("mirror-link", contract as never) as ServerSession<any>;
self.postMessage({ cells: readouts.at(-1)!.cells.length, ...RIG });
