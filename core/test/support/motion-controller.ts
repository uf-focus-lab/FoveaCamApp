// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// A protocol 4.5.0 controller on a pty that plays segments and fires
// triggers (motion-controller-worker.ts), with a skewed clock and jittered
// replies, plus the host-side mapping from Arv steadyNowNs to its clock.

import { closeSync } from "node:fs";
import { once } from "node:events";
import { MessageChannel, Worker } from "node:worker_threads";
import { steadyNowNs } from "core";
import { Protocol, __serialTestPty } from "core/Controller";

export interface MotionControllerOptions {
  skewPpm?: number;
  ackJitterUs?: number;
  spliceLeadUs?: number;
  strobeRiseUs?: number;
  base?: number;
  grantLifted?: boolean;
  /** What a real controller's store holds; this one has none. */
  records?: unknown;
}

/** One cubic segment as the controller played it, controller µs and d. */
export interface PlayedSegment {
  start: number;
  dur: number;
  p0x: number;
  p0y: number;
  p1x: number;
  p1y: number;
  p2x: number;
  p2y: number;
  p3x: number;
  p3y: number;
}

export interface SegmentsEntry {
  atUs: number;
  lane: number;
  first: number;
  count: number;
  tStart: number;
  tailBefore: number;
  status: number;
}

export interface LaneView {
  tail: number;
  playing: number;
  queued: number;
  braking: boolean;
  brakes: number;
  underruns: number;
  minDepthUs: number | null;
  streaming: boolean;
  hold: { x: number; y: number };
}

export interface ControllerLog {
  segments: SegmentsEntry[];
  triggers: { atUs: number; first: number; count: number; status: number }[];
  halts: number[];
  /** Triggers fired past the firmware's tolerance by this controller's own loop. */
  lateFires: { id: number; open: number; queuedAt: number; firedAt: number }[];
  faults: { kind: number; lane: number; seq: number; at: number }[];
  exposures: { id: number; status: number }[];
  states: number;
  lastProp: number;
  droppedReplies: { prop: number; seq: number; at: number }[];
  heldReplies: { prop: number; seq: number; at: number }[];
  /** Replies (seq) and exposure records (id) sent with a corrupted CRC. */
  corrupted: { prop: number; seq: number; id: number | null; at: number }[];
}

export class MotionController {
  readonly path: string;
  private readonly fd: number;
  private readonly worker: Worker;
  private readonly port: import("node:worker_threads").MessagePort;
  private readonly pending = new Map<number, (v: unknown) => void>();
  private nextId = 1;
  private readonly base: number;
  private readonly h0: bigint;
  private skewPpm: number;
  private readonly hostToHr: bigint;

  private constructor(
    fd: number,
    path: string,
    worker: Worker,
    port: import("node:worker_threads").MessagePort,
    base: number,
    h0: bigint,
    skewPpm: number,
  ) {
    this.fd = fd;
    this.path = path;
    this.worker = worker;
    this.port = port;
    this.base = base;
    this.h0 = h0;
    this.skewPpm = skewPpm;
    this.hostToHr = MotionController.hrOffset();
    port.on("message", (m: { id?: number; result?: unknown }) => {
      if (m.id === undefined) return;
      this.pending.get(m.id)?.(m.result);
      this.pending.delete(m.id);
    });
  }

  /** steadyNowNs - hrtime, from the fastest of many back-to-back pairs. */
  private static hrOffset(): bigint {
    let best: bigint | null = null;
    let width = Infinity;
    for (let i = 0; i < 200; i++) {
      const a = process.hrtime.bigint();
      const s = steadyNowNs();
      const b = process.hrtime.bigint();
      if (Number(b - a) < width) {
        width = Number(b - a);
        best = s - (a + (b - a) / 2n);
      }
    }
    return best!;
  }

  static async start(options: MotionControllerOptions = {}): Promise<MotionController> {
    const pty = __serialTestPty();
    const channel = new MessageChannel();
    const base = options.base ?? 1_000_000 + Math.floor(Math.random() * 1e9);
    const skewPpm = options.skewPpm ?? 0;
    const worker = new Worker(new URL("./motion-controller-worker.ts", import.meta.url), {
      workerData: {
        fd: pty.fd,
        port: channel.port2,
        base,
        skewPpm,
        ackJitterUs: options.ackJitterUs ?? 0,
        spliceLeadUs: options.spliceLeadUs ?? 200,
        strobeRiseUs: options.strobeRiseUs ?? 20,
        grantLifted: options.grantLifted ?? true,
        limits: { ...Protocol.Limits },
      },
      transferList: [channel.port2],
    });
    const [ready] = (await once(channel.port1, "message")) as [{ h0: string }];
    return new MotionController(pty.fd, pty.path, worker, channel.port1, base, BigInt(ready.h0), skewPpm);
  }

  private call<T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
    const id = this.nextId++;
    return new Promise((resolve) => {
      this.pending.set(id, resolve as (v: unknown) => void);
      this.port.postMessage({ id, cmd, ...args });
    });
  }

  query() {
    return this.call<{ enabled: boolean; log: ControllerLog; lanes: LaneView[]; nowUs: number }>("query");
  }
  resetDepth() {
    return this.call<boolean>("resetDepth");
  }
  /** The played path at controller times `t`, brakes included. */
  eval(lane: number, t: number[]) {
    return this.call<{ x: number; y: number; vx: number; vy: number }[]>("eval", { lane, t });
  }
  /** Played and queued segments of a lane that end after `from`. */
  played(lane: number, from: number) {
    return this.call<PlayedSegment[]>("played", { lane, from });
  }
  set(values: { spliceLeadUs?: number; ackJitterUs?: number; ackDelayUs?: number; skewPpm?: number; profile?: number; grantLifted?: boolean }) {
    if (values.skewPpm !== undefined) this.skewPpm = values.skewPpm;
    return this.call<boolean>("set", values);
  }

  /** Once both lanes ran dry in silence, sends their underruns just ahead of the next STATE reply. */
  lateUnderruns() {
    return this.call<boolean>("lateUnderruns");
  }

  /** Refuses the next SEGMENTS write for its slew, whatever it holds. */
  refuseNext() {
    return this.call<boolean>("refuseNext");
  }

  /** Executes the next request of `prop` (a wire property code) and drops its reply. */
  dropReply(prop: number) {
    return this.call<boolean>("dropReply", { prop });
  }

  /** Executes the next request of `prop` and sends its reply with a corrupted CRC. */
  corruptReply(prop: number) {
    return this.call<boolean>("corruptReply", { prop });
  }

  /** Sends the next EXPOSURE record with a corrupted CRC; `whileHeld`: the next one sent while a held reply waits. */
  corruptRecord(whileHeld = false) {
    return this.call<boolean>("corruptRecord", { whileHeld });
  }

  /** Executes the next request of `prop` at once and sends its reply, and every reply after it, `us` later. */
  holdReply(prop: number, us: number) {
    return this.call<boolean>("holdReply", { prop, us });
  }

  /** Stops the controller's loop for `ms`: nothing is read, played, fired or answered meanwhile. */
  stall(ms: number) {
    return this.call<boolean>("stall", { ms });
  }

  /** Stops the controller's main loop for `ms`: nothing is read or answered meanwhile, while segments play and triggers fire on time, as the firmware's interrupts do. */
  stallLoop(ms: number) {
    return this.call<boolean>("stallLoop", { ms });
  }

  /** Disarms as on lease expiry and pushes STATE. */
  disarm() {
    return this.call<boolean>("disarm");
  }

  /** The controller's true clock (µs) at a host steadyNowNs. */
  controllerUs(hostNs: bigint): number {
    const hr = hostNs - this.hostToHr;
    return this.base + (Number(hr - this.h0) / 1000) * (1 + this.skewPpm * 1e-6);
  }

  async stop(): Promise<void> {
    const exited = once(this.worker, "exit");
    await this.call("quit");
    await exited;
    this.port.close();
    closeSync(this.fd);
  }
}
