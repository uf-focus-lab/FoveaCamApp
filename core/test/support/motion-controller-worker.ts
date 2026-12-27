// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Worker playing a protocol 4.5.0 controller that executes SEGMENTS and
// TRIGGERS against its own clock: per-lane queues with the arrival checks,
// playback, underrun brake, timed triggers with scripted strobes and EXPOSURE
// reports. The clock may be skewed and replies delayed by random jitter. It
// grants the lifted profile when asked unless told not to. It polls in a
// tight loop so the round trip stays near the pty's own.

import { readSync, writeSync } from "node:fs";
import { type MessagePort, receiveMessageOnPort, workerData } from "node:worker_threads";
import { Method, Prop, type Packet, corrupt, frame, split, state } from "./wire.ts";

const config = workerData as {
  fd: number;
  port: MessagePort;
  base: number;
  skewPpm: number;
  ackJitterUs: number;
  spliceLeadUs: number;
  strobeRiseUs: number;
  grantLifted: boolean;
  limits: typeof import("core/Controller").Protocol.Limits;
};
const { fd, port, limits } = config;

const { D_MAX, LANE_SEGMENTS: CAPACITY } = limits;
interface Caps {
  slew: number;
  accel: number;
  join: number;
}
const BASELINE: Caps = { slew: limits.SLEW_D_PER_MS, accel: limits.ACCELERATION_D_PER_MS2, join: limits.JOIN_STEP_D_PER_MS };
const LIFTED: Caps = { slew: limits.LIFTED_SLEW_D_PER_MS, accel: limits.LIFTED_ACCELERATION_D_PER_MS2, join: limits.LIFTED_JOIN_STEP_D_PER_MS };
const TRIGGER_QUEUE = 256;
// The firmware allows 100 µs; a JS loop sharing the host with the stream
// thread cannot promise that, and lateness is not what these tests measure.
// A fire between the two is logged: its strobe opens late and may read Short.
const FIRMWARE_TRIGGER_TOLERANCE_US = 100;
const TRIGGER_TOLERANCE_US = 2000;
const LEASE_US = 3_000_000;

const Status = {
  Malformed: 1,
  Disabled: 3,
  Busy: 4,
  Range: 5,
  Late: 6,
  Full: 7,
  Slew: 10,
  Acceleration: 11,
  Join: 12,
  Gap: 13,
  Cancelled: 14,
  Overlap: 18,
};

const h0 = process.hrtime.bigint();
let skew = config.skewPpm * 1e-6;
let jitterUs = config.ackJitterUs;
let delayUs = 0;
let spliceLeadUs = config.spliceLeadUs;
let grantLifted = config.grantLifted;
let profile = 0;
let grant = 1;
let refuseNext = 0;
const nowUs = () => config.base + (Number(process.hrtime.bigint() - h0) / 1000) * (1 + skew);

interface Seg {
  seq: number;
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

interface Brake {
  t0: number;
  x: number;
  vx: number;
  tx: number;
  y: number;
  vy: number;
  ty: number;
}

interface Lane {
  queue: Seg[];
  // The last segments queued since the lane was reset, by sequence number.
  ring: Seg[];
  played: Seg[];
  tail: number;
  holdX: number;
  holdY: number;
  brake: Brake | null;
  brakes: number;
  brakeLog: Brake[];
  underruns: number;
  minDepthUs: number;
  streaming: boolean;
}

const newLane = (): Lane => ({
  queue: [],
  ring: [],
  played: [],
  tail: 0,
  holdX: 0,
  holdY: 0,
  brake: null,
  brakes: 0,
  brakeLog: [],
  underruns: 0,
  minDepthUs: Infinity,
  streaming: false,
});

const lanes: Lane[] = [newLane(), newLane()];
let enabled = false;
let lastAckUs = nowUs();
let suspended = 0;
let stream = Buffer.alloc(0);
let loopGapUs = 0;

interface TriggerItem {
  id: number;
  open: number;
  pulse: number;
  cams: number;
  queuedAt: number;
}
interface OpenRecord extends TriggerItem {
  frame: number;
  fired: number;
}
let triggerQueue: TriggerItem[] = [];
let triggerNext = 0;
let triggerTail = 0;
let frames = 0;
const openRecords: OpenRecord[] = [];

const log = {
  segments: [] as {
    atUs: number;
    lane: number;
    first: number;
    count: number;
    tStart: number;
    tailBefore: number;
    status: number;
  }[],
  triggers: [] as { atUs: number; first: number; count: number; status: number }[],
  halts: [] as number[],
  // Triggers this controller fired past the firmware's tolerance.
  lateFires: [] as { id: number; open: number; queuedAt: number; firedAt: number }[],
  faults: [] as { kind: number; lane: number; seq: number; at: number }[],
  exposures: [] as { id: number; status: number }[],
  states: 0,
  lastProp: 0,
  droppedReplies: [] as { prop: number; seq: number; at: number }[],
  heldReplies: [] as { prop: number; seq: number; at: number }[],
  // Replies (seq) and pushes (exposure id) sent with a corrupted CRC.
  corrupted: [] as { prop: number; seq: number; id: number | null; at: number }[],
};

const playingSeq = (l: Lane) => (l.queue.length ? l.queue[0].seq : l.tail);
const velocityAt = (s: Seg) => ({ x: (3 * (s.p3x - s.p2x)) / s.dur, y: (3 * (s.p3y - s.p2y)) / s.dur });

function bezier(a: number, b: number, c: number, d: number, u: number) {
  const v = 1 - u;
  return v * v * v * a + 3 * u * v * v * b + 3 * u * u * v * c + u * u * u * d;
}
function bezierRate(a: number, b: number, c: number, d: number, u: number) {
  const v = 1 - u;
  return 3 * (v * v * (b - a) + 2 * u * v * (c - b) + u * u * (d - c));
}
function evalSeg(s: Seg, t: number) {
  const u = Math.min(1, Math.max(0, (t - s.start) / s.dur));
  return {
    x: bezier(s.p0x, s.p1x, s.p2x, s.p3x, u),
    y: bezier(s.p0y, s.p1y, s.p2y, s.p3y, u),
    vx: bezierRate(s.p0x, s.p1x, s.p2x, s.p3x, u) / s.dur,
    vy: bezierRate(s.p0y, s.p1y, s.p2y, s.p3y, u) / s.dur,
  };
}

// The baseline profile's brake, in either profile: the firmware's lifted one is
// shaped by the stored records, which this controller has none of.
function brakeAxis(p: number, v: number, T: number, dt: number) {
  const decel = BASELINE.accel / 1e6;
  if (dt >= T) return p + v * T * 0.5;
  const s = v < 0 ? -1 : 1;
  return p + v * dt - s * decel * dt * dt * 0.5;
}
function startBrake(l: Lane, t0: number, x: number, y: number, vx: number, vy: number) {
  const slew = BASELINE.slew / 1e3;
  const decel = BASELINE.accel / 1e6;
  vx = Math.max(-slew, Math.min(slew, vx));
  vy = Math.max(-slew, Math.min(slew, vy));
  l.brake = { t0, x, vx, tx: Math.abs(vx) / decel, y, vy, ty: Math.abs(vy) / decel };
  l.brakes++;
  l.brakeLog.push(l.brake);
  if (l.brakeLog.length > 100) l.brakeLog.shift();
}
const clampD = (v: number) => Math.max(-D_MAX, Math.min(D_MAX, v));
function brakeRest(b: Brake) {
  return {
    x: Math.round(clampD(brakeAxis(b.x, b.vx, b.tx, b.tx))),
    y: Math.round(clampD(brakeAxis(b.y, b.vy, b.ty, b.ty))),
  };
}

function pushFault(kind: number, lane: number, seq: number, value: number, at: number) {
  const b = Buffer.alloc(20);
  b[0] = kind;
  b[1] = lane;
  b.writeUInt16LE(1, 2);
  b.writeBigUInt64LE(BigInt(Math.floor(at)), 4);
  b.writeUInt32LE(seq >>> 0, 12);
  b.writeInt32LE(value | 0, 16);
  log.faults.push({ kind, lane, seq, at });
  send(frame(Method.SYN, Prop.FAULT, 0, b));
}

function advance(l: Lane, index: number, t: number) {
  if (l.brake && t >= l.brake.t0 + Math.max(l.brake.tx, l.brake.ty)) {
    const rest = brakeRest(l.brake);
    l.holdX = rest.x;
    l.holdY = rest.y;
    l.brake = null;
  }
  while (l.queue.length && l.queue[0].start + l.queue[0].dur <= t) {
    const s = l.queue.shift()!;
    l.played.push(s);
    if (l.played.length > 50_000) l.played.splice(0, 10_000);
    l.holdX = s.p3x;
    l.holdY = s.p3y;
    if (!l.queue.length) {
      const v = velocityAt(s);
      if (v.x !== 0 || v.y !== 0) {
        const end = s.start + s.dur;
        startBrake(l, end, s.p3x, s.p3y, v.x, v.y);
        l.underruns++;
        suspended |= index === 0 ? 2 : 4;
        pushFault(1, index, s.seq, Math.round(Math.max(Math.abs(v.x), Math.abs(v.y)) * 1000), end);
      }
    }
  }
  if (l.queue.length && l.queue[0].start <= t) {
    const depth = l.queue[l.queue.length - 1].start + l.queue[l.queue.length - 1].dur - t;
    l.streaming = true;
    l.minDepthUs = Math.min(l.minDepthUs, depth);
  }
}

function brakeRate(v: number, T: number, dt: number) {
  return dt >= T ? 0 : v * (1 - dt / T);
}

function evalBrake(b: Brake, t: number) {
  const dt = t - b.t0;
  return {
    x: clampD(brakeAxis(b.x, b.vx, b.tx, dt)),
    y: clampD(brakeAxis(b.y, b.vy, b.ty, dt)),
    vx: brakeRate(b.vx, b.tx, dt),
    vy: brakeRate(b.vy, b.ty, dt),
  };
}

/** The played path at `t`, brakes included. */
function evalLane(l: Lane, t: number) {
  let seg: Seg | undefined;
  for (let i = l.queue.length - 1; i >= 0 && !seg; i--) if (l.queue[i].start <= t) seg = l.queue[i];
  for (let i = l.played.length - 1; i >= 0 && !seg; i--) if (l.played[i].start <= t) seg = l.played[i];
  let brake: Brake | undefined;
  for (let i = l.brakeLog.length - 1; i >= 0 && !brake; i--) if (l.brakeLog[i].t0 <= t) brake = l.brakeLog[i];
  if (brake && (!seg || brake.t0 >= seg.start)) return evalBrake(brake, t);
  if (seg) return t < seg.start + seg.dur ? evalSeg(seg, t) : { x: seg.p3x, y: seg.p3y, vx: 0, vy: 0 };
  return { x: l.holdX, y: l.holdY, vx: 0, vy: 0 };
}

function seqAt(l: Lane, t: number) {
  for (const s of l.queue) if (s.start <= t && t < s.start + s.dur) return s.seq;
  for (let i = l.played.length - 1; i >= 0; i--) {
    const s = l.played[i];
    if (s.start <= t && t < s.start + s.dur) return s.seq;
  }
  return l.tail;
}

function tailPose(l: Lane) {
  if (l.queue.length) return { x: l.queue[l.queue.length - 1].p3x, y: l.queue[l.queue.length - 1].p3y };
  if (l.brake) return brakeRest(l.brake);
  return { x: l.holdX, y: l.holdY };
}

function check(p0x: number, p0y: number, join: { dx: number; dy: number; dur: number }, segs: Seg[]) {
  const caps = profile ? LIFTED : BASELINE;
  for (const s of segs) {
    const T = s.dur;
    if (T === 0) return Status.Malformed;
    const xs = [p0x, s.p1x, s.p2x, s.p3x];
    const ys = [p0y, s.p1y, s.p2y, s.p3y];
    for (let i = 1; i < 4; i++) if (Math.abs(xs[i]) > D_MAX || Math.abs(ys[i]) > D_MAX) return Status.Range;
    for (let i = 1; i < 4; i++)
      for (const a of [xs, ys]) if (3 * Math.abs(a[i] - a[i - 1]) * 1000 > caps.slew * T) return Status.Slew;
    for (let i = 2; i < 4; i++)
      for (const a of [xs, ys])
        if (6 * Math.abs(a[i - 2] - 2 * a[i - 1] + a[i]) * 1e6 > caps.accel * T * T) return Status.Acceleration;
    const Tp = join.dur || 1;
    if (3 * Math.abs((xs[1] - xs[0]) * Tp - join.dx * T) * 1000 > caps.join * T * Tp) return Status.Join;
    if (3 * Math.abs((ys[1] - ys[0]) * Tp - join.dy * T) * 1000 > caps.join * T * Tp) return Status.Join;
    p0x = s.p3x;
    p0y = s.p3y;
    join = { dx: s.p3x - s.p2x, dy: s.p3y - s.p2y, dur: T };
  }
  return 0;
}

// ---- transport ----------------------------------------------------------

const outbox: { due: number; bytes: Buffer }[] = [];
// A full pty (a burst of held replies while the host is stalled) waits, as
// a UART would.
// What the main loop sends while it stalls, sent once it runs again.
let deferred: Buffer[] | null = null;
function send(bytes: Buffer) {
  if (deferred) return void deferred.push(bytes);
  for (let at = 0; at < bytes.length;) {
    try {
      at += writeSync(fd, bytes, at);
    } catch (e) {
      const { code } = e as NodeJS.ErrnoException;
      if (code === "EIO") return; // the host closed the port
      if (code !== "EAGAIN") throw e;
      Atomics.wait(nap, 0, 0, 0.1);
    }
  }
}
// Replies keep request order, as on the wire; jitter only delays them.
function reply(bytes: Buffer) {
  const delay = delayUs + (jitterUs > 0 ? Math.random() * jitterUs : 0);
  if (delay < 1 && !outbox.length) return send(bytes);
  outbox.push({ due: Math.max(nowUs() + delay, outbox.at(-1)?.due ?? 0), bytes });
}
// Replies to drop, per property: the request is executed, its reply lost.
const dropReplies = new Map<number, number>();
/** With the next STATE asked for once both lanes ran dry in silence, their underruns go out ahead of its reply. */
let lateUnderruns = false;
const dropped = (p: Packet) => {
  const n = dropReplies.get(p.prop) ?? 0;
  if (!n) return false;
  dropReplies.set(p.prop, n - 1);
  log.droppedReplies.push({ prop: p.prop, seq: p.seq, at: nowUs() });
  return true;
};
// Replies to hold back, per property: the request is executed at once, its
// reply (and every reply after it, in wire order) sent `us` later.
const holdReplies = new Map<number, { count: number; us: number }>();
const held = (p: Packet) => {
  const h = holdReplies.get(p.prop);
  if (!h?.count) return false;
  h.count--;
  log.heldReplies.push({ prop: p.prop, seq: p.seq, at: nowUs() });
  return true;
};
// Replies to corrupt, per property: the request is executed, its reply
// arrives with a bad CRC.
const corruptReplies = new Map<number, number>();
const corrupted = (p: Packet) => {
  const n = corruptReplies.get(p.prop) ?? 0;
  if (!n) return false;
  corruptReplies.set(p.prop, n - 1);
  log.corrupted.push({ prop: p.prop, seq: p.seq, id: null, at: nowUs() });
  return true;
};
// Exposure records to corrupt; `whileHeld`: only one sent while a held
// reply waits in the outbox.
const corruptRecords: { whileHeld: boolean }[] = [];
const answer = (p: Packet, framed: Buffer) => {
  if (dropped(p)) return;
  const bytes = corrupted(p) ? corrupt(framed) : framed;
  if (!held(p)) return reply(bytes);
  outbox.push({ due: Math.max(nowUs() + holdReplies.get(p.prop)!.us, outbox.at(-1)?.due ?? 0), bytes });
};
const ack = (p: Packet, payload: Uint8Array = Buffer.alloc(0)) => {
  lastAckUs = nowUs();
  answer(p, frame(Method.ACK, p.prop, p.seq, payload));
};
const rej = (p: Packet, code: number, reason: string) => {
  answer(p, frame(Method.REJ, p.prop, p.seq, Buffer.concat([Buffer.from([code]), Buffer.from(reason)])));
};

function snapshot(now: number) {
  const s = state({
    enabled,
    bias: 29490,
    now: BigInt(Math.floor(now)),
    profile,
    grant,
    lanes: lanes.map((l) => {
      const pose = tailPose(l);
      const moving = l.queue.length && l.queue[0].start <= now;
      return [playingSeq(l), l.tail, CAPACITY - (l.tail - playingSeq(l)), (moving ? 1 : 0) | (l.brake ? 3 : 0), pose.x, pose.y] as [
        number,
        number,
        number,
        number,
        number,
        number,
      ];
    }),
    triggersFree: TRIGGER_QUEUE - (triggerTail - triggerNext),
    counters: [Math.round(loopGapUs), 0, 0, 0],
  });
  loopGapUs = 0;
  return s;
}

function reset(l: Lane) {
  l.queue = [];
  l.ring = [];
  l.brake = null;
  l.holdX = l.holdY = 0;
}

/** What one segment draws, wherever it starts. */
type Drawn = Pick<Seg, "dur" | "p1x" | "p1y" | "p2x" | "p2y" | "p3x" | "p3y">;

function segments(p: Packet, now: number) {
  const count = p.payload[1];
  const valid = count >= 1 && count <= 16 && p.payload.length === 14 + 14 * count;
  queueSegments(p, now, p.payload[0], valid ? count : 0, p.payload.readUInt32LE(2), Number(p.payload.readBigUInt64LE(6)), (i) => {
    const o = 14 + i * 14;
    return {
      dur: p.payload.readUInt16LE(o),
      p1x: p.payload.readInt16LE(o + 2),
      p1y: p.payload.readInt16LE(o + 4),
      p2x: p.payload.readInt16LE(o + 6),
      p2y: p.payload.readInt16LE(o + 8),
      p3x: p.payload.readInt16LE(o + 10),
      p3y: p.payload.readInt16LE(o + 12),
    };
  });
}

function repeat(p: Packet, now: number) {
  const lane = p.payload[0];
  const first = p.payload.readUInt32LE(1);
  const back = p.payload.readUInt16LE(13);
  const count = p.payload.readUInt16LE(15);
  const valid = count <= 256 && back >= 1 && back <= CAPACITY;
  queueSegments(p, now, lane, valid ? count : 0, first, Number(p.payload.readBigUInt64LE(5)), (i) => {
    const seq = first + (i % back) - back;
    const held = lanes[lane].ring[seq % CAPACITY];
    return held?.seq === seq ? held : null;
  });
}

function queueSegments(p: Packet, now: number, lane: number, count: number, first: number, tStart: number, drawn: (i: number) => Drawn | null) {
  const l = lanes[lane];
  const entry = { atUs: now, lane, first, count, tStart, tailBefore: l?.tail ?? 0, status: 0 };
  log.segments.push(entry);
  const refuse = (code: number, why: string) => {
    entry.status = code;
    rej(p, code, why);
  };
  if (!l || !count) return refuse(Status.Malformed, "bad");
  if (!enabled) return refuse(Status.Disabled, "disabled");
  advance(l, lane, now);
  if (l.brake) return refuse(Status.Busy, "Lane is braking");
  const playing = playingSeq(l);
  if (first > l.tail) return refuse(Status.Gap, "first_seq is beyond tail_seq");
  if (first < playing) return refuse(Status.Late, "Segment already played");
  let p0x: number, p0y: number;
  let join = { dx: 0, dy: 0, dur: 1 };
  if (first > playing) {
    const prev = l.queue.find((s) => s.seq === first - 1)!;
    if (tStart !== prev.start + prev.dur) return refuse(Status.Gap, "t_start does not continue the queue");
    p0x = prev.p3x;
    p0y = prev.p3y;
    join = { dx: prev.p3x - prev.p2x, dy: prev.p3y - prev.p2y, dur: prev.dur };
  } else {
    if (l.queue.length && l.queue[0].start <= now) return refuse(Status.Late, "Segment already playing");
    if (l.queue.length && l.queue[0].start < now + spliceLeadUs) return refuse(Status.Late, "Replaced segment starts too soon");
    p0x = l.holdX;
    p0y = l.holdY;
  }
  if (tStart < now + spliceLeadUs) return refuse(Status.Late, "Splice starts too soon");
  if (first + count - playing > CAPACITY) return refuse(Status.Full, "full");
  const segs: Seg[] = [];
  let t = tStart;
  let x0 = p0x;
  let y0 = p0y;
  for (let i = 0; i < count; i++) {
    const d = drawn(i);
    if (!d) return refuse(Status.Gap, "The repeated segments are gone");
    const s: Seg = { ...d, seq: first + i, start: t, p0x: x0, p0y: y0 };
    segs.push(s);
    t += s.dur;
    x0 = s.p3x;
    y0 = s.p3y;
  }
  const verdict = refuseNext || check(p0x, p0y, join, segs);
  refuseNext = 0;
  if (verdict) return refuse(verdict, "check");
  l.queue = l.queue.filter((s) => s.seq < first).concat(segs);
  for (const s of segs) l.ring[s.seq % CAPACITY] = s;
  l.tail = first + count;
  suspended &= ~(lane === 0 ? 2 : 4);
  const pose = tailPose(l);
  const b = Buffer.alloc(23);
  b[0] = lane;
  b.writeBigUInt64LE(BigInt(Math.floor(now)), 1);
  b.writeUInt32LE(playingSeq(l), 9);
  b.writeUInt32LE(l.tail, 13);
  b.writeUInt16LE(CAPACITY - (l.tail - playingSeq(l)), 17);
  b.writeInt16LE(pose.x, 19);
  b.writeInt16LE(pose.y, 21);
  ack(p, b);
}

function triggers(p: Packet, now: number) {
  const count = p.payload[0];
  const first = p.payload.readUInt32LE(1);
  const entry = { atUs: now, first, count, status: 0 };
  log.triggers.push(entry);
  const refuse = (code: number, why: string) => {
    entry.status = code;
    rej(p, code, why);
  };
  if (count > 15 || p.payload.length !== 5 + 13 * count) return refuse(Status.Malformed, "bad");
  if (first > triggerTail) return refuse(Status.Gap, "first_id is beyond tail_id");
  if (count === 0) {
    triggerQueue = triggerQueue.filter((t) => t.id < first);
    triggerTail = Math.max(first, triggerNext);
    return triggersAck(p, now);
  }
  if (first < triggerNext) return refuse(Status.Late, "Trigger already fired");
  if (first + count - triggerNext > TRIGGER_QUEUE) return refuse(Status.Full, "full");
  const kept = triggerQueue.filter((t) => t.id < first);
  const busy = [0, 0, 0];
  let lastOpen = -1;
  const occupy = (t: { open: number; pulse: number; cams: number }) => {
    for (let c = 0; c < 3; c++) if (t.cams & (1 << c)) busy[c] = Math.max(busy[c], t.open + t.pulse);
  };
  for (const t of kept) {
    occupy(t);
    lastOpen = Math.max(lastOpen, t.open);
  }
  for (const r of openRecords) occupy({ open: r.open, pulse: r.pulse, cams: r.cams });
  const items: TriggerItem[] = [];
  for (let i = 0; i < count; i++) {
    const o = 5 + i * 13;
    const t = {
      id: first + i,
      open: Number(p.payload.readBigUInt64LE(o)),
      pulse: p.payload.readUInt32LE(o + 8),
      cams: p.payload[o + 12],
      queuedAt: now,
    };
    if (!t.cams || t.cams > 7 || !t.pulse) return refuse(Status.Malformed, "bad trigger");
    if (t.open <= lastOpen) return refuse(Status.Malformed, "Open times must increase");
    for (let c = 0; c < 3; c++) if (t.cams & (1 << c) && t.open < busy[c]) return refuse(Status.Overlap, "overlap");
    occupy(t);
    lastOpen = t.open;
    items.push(t);
  }
  triggerQueue = kept.concat(items);
  triggerTail = first + count;
  triggersAck(p, now);
}

function triggersAck(p: Packet, now: number) {
  const b = Buffer.alloc(14);
  b.writeBigUInt64LE(BigInt(Math.floor(now)), 0);
  b.writeUInt32LE(triggerTail, 8);
  b.writeUInt16LE(TRIGGER_QUEUE - (triggerTail - triggerNext), 12);
  ack(p, b);
}

function exposure(id: number, status: number, r?: OpenRecord, release = 0) {
  const b = Buffer.alloc(93);
  b.writeUInt32LE(id, 0);
  b.writeUInt32LE(r?.frame ?? 0, 4);
  b[8] = r?.cams ?? 0;
  b[9] = status;
  if (r) {
    b.writeBigUInt64LE(BigInt(Math.floor(r.fired)), 10);
    b.writeBigUInt64LE(BigInt(Math.floor(release)), 18);
    [2, 4].forEach((bit, eye) => {
      if (!(r.cams & bit)) return;
      const o = 26 + eye * 32;
      const rise = r.fired + config.strobeRiseUs;
      const fall = release;
      const l = lanes[eye];
      const a = evalLane(l, rise);
      const z = evalLane(l, fall);
      b.writeBigUInt64LE(BigInt(Math.floor(rise)), o);
      b.writeBigUInt64LE(BigInt(Math.floor(fall)), o + 8);
      b.writeUInt32LE(seqAt(l, rise), o + 16);
      b.writeUInt32LE(seqAt(l, fall), o + 20);
      b.writeInt16LE(Math.round(a.x), o + 24);
      b.writeInt16LE(Math.round(a.y), o + 26);
      b.writeInt16LE(Math.round(z.x), o + 28);
      b.writeInt16LE(Math.round(z.y), o + 30);
    });
  }
  log.exposures.push({ id, status });
  const framed = frame(Method.SYN, Prop.EXPOSURE, 0, b);
  const at = corruptRecords.findIndex((c) => !c.whileHeld || outbox.length > 0);
  if (at < 0) return send(framed);
  corruptRecords.splice(at, 1);
  log.corrupted.push({ prop: Prop.EXPOSURE, seq: 0, id, at: nowUs() });
  send(corrupt(framed));
}

function serviceTriggers(now: number) {
  while (triggerQueue.length && triggerQueue[0].open <= now) {
    const t = triggerQueue.shift()!;
    triggerNext = t.id + 1;
    if (now > t.open + FIRMWARE_TRIGGER_TOLERANCE_US)
      log.lateFires.push({ id: t.id, open: t.open, queuedAt: t.queuedAt, firedAt: now });
    if (now > t.open + TRIGGER_TOLERANCE_US) exposure(t.id, Status.Late);
    else if (t.cams & suspended) exposure(t.id, Status.Cancelled);
    else openRecords.push({ ...t, frame: ++frames, fired: now });
  }
  for (let i = openRecords.length - 1; i >= 0; i--) {
    const r = openRecords[i];
    const release = r.open + r.pulse;
    if (now >= release + 50) {
      openRecords.splice(i, 1);
      exposure(r.id, 0, r, release);
    }
  }
}

// An autonomous disarm, as on lease expiry.
function disarm(now: number) {
  enabled = false;
  lanes.forEach(reset);
  for (const t of triggerQueue) exposure(t.id, Status.Disabled);
  triggerQueue = [];
  triggerNext = triggerTail;
  send(frame(Method.SYN, Prop.STATE, 0, snapshot(now)));
}

function halt(p: Packet, now: number) {
  log.halts.push(now);
  const b = Buffer.alloc(28);
  lanes.forEach((l, i) => {
    advance(l, i, now);
    if (l.queue.length && l.queue[0].start <= now) {
      const q = evalLane(l, now);
      startBrake(l, now, q.x, q.y, q.vx, q.vy);
      l.played.push(l.queue[0]);
    }
    l.queue = [];
    l.tail = playingSeq(l);
    const pose = tailPose(l);
    b.writeUInt32LE(l.tail, 8 + i * 4);
    b.writeInt16LE(pose.x, 20 + i * 2);
    b.writeInt16LE(pose.y, 24 + i * 2);
  });
  for (const t of triggerQueue) exposure(t.id, Status.Cancelled);
  triggerQueue = [];
  triggerNext = triggerTail;
  b.writeBigUInt64LE(BigInt(Math.floor(now)), 0);
  b.writeUInt32LE(triggerTail, 16);
  ack(p, b);
}

function handle(p: Packet) {
  const now = nowUs();
  log.lastProp = p.prop;
  if (p.seq === 0) {
    if (p.method === Method.SET && p.prop === Prop.ENABLE && p.payload[0] === 0) {
      enabled = false;
      lanes.forEach(reset);
    }
    return;
  }
  switch (p.prop) {
    case Prop.VERSION:
      return ack(p, Buffer.from([4, 5, 0]));
    case Prop.STATE:
      log.states++;
      if (lateUnderruns && lanes.every((l) => !l.queue.length && l.played.length)) {
        lateUnderruns = false;
        lanes.forEach((l, i) => {
          const s = l.played.at(-1)!, v = velocityAt(s);
          if (v.x === 0 && v.y === 0) pushFault(1, i, s.seq, 0, s.start + s.dur);
        });
      }
      return ack(p, snapshot(now));
    case Prop.ENABLE: {
      enabled = p.payload[0] !== 0;
      lanes.forEach((l) => {
        reset(l);
        l.tail = playingSeq(l);
      });
      if (enabled) {
        const lifted = p.payload[1] === 1;
        profile = lifted && grantLifted ? 1 : 0;
        grant = !lifted ? 1 : grantLifted ? 0 : 7;
      }
      return ack(p, Buffer.from([enabled ? 1 : 0, profile, grant]));
    }
    case Prop.SEGMENTS:
      return segments(p, now);
    case Prop.REPEAT:
      return repeat(p, now);
    case Prop.TRIGGERS:
      return triggers(p, now);
    case Prop.HALT:
      return halt(p, now);
    default:
      return rej(p, 2, "unknown property");
  }
}

// ---- loop ---------------------------------------------------------------

const chunk = Buffer.alloc(65536);
const nap = new Int32Array(new SharedArrayBuffer(4));
let running = true;
let lastLoop = nowUs();

function query(cmd: string, args: Record<string, unknown>) {
  if (cmd === "query")
    return {
      enabled,
      log,
      lanes: lanes.map((l) => ({
        tail: l.tail,
        playing: playingSeq(l),
        queued: l.queue.length,
        braking: !!l.brake,
        brakes: l.brakes,
        underruns: l.underruns,
        minDepthUs: l.minDepthUs,
        streaming: l.streaming,
        hold: { x: l.holdX, y: l.holdY },
      })),
      nowUs: nowUs(),
    };
  if (cmd === "resetDepth") {
    for (const l of lanes) l.minDepthUs = Infinity;
    return true;
  }
  if (cmd === "played") {
    const l = lanes[args.lane as number];
    const from = args.from as number;
    return l.played
      .concat(l.queue)
      .filter((s) => s.start + s.dur > from)
      .map(({ start, dur, p0x, p0y, p1x, p1y, p2x, p2y, p3x, p3y }) => ({ start, dur, p0x, p0y, p1x, p1y, p2x, p2y, p3x, p3y }));
  }
  if (cmd === "eval") {
    const l = lanes[args.lane as number];
    return (args.t as number[]).map((t) => evalLane(l, t));
  }
  if (cmd === "refuseNext") {
    refuseNext = Status.Slew;
    return true;
  }
  if (cmd === "set") {
    if (typeof args.spliceLeadUs === "number") spliceLeadUs = args.spliceLeadUs;
    if (typeof args.ackDelayUs === "number") delayUs = args.ackDelayUs;
    if (typeof args.ackJitterUs === "number") jitterUs = args.ackJitterUs;
    if (typeof args.skewPpm === "number") skew = args.skewPpm * 1e-6;
    if (typeof args.profile === "number") profile = args.profile;
    if (typeof args.grantLifted === "boolean") grantLifted = args.grantLifted;
    return true;
  }
  if (cmd === "dropReply") {
    const prop = args.prop as number;
    dropReplies.set(prop, (dropReplies.get(prop) ?? 0) + 1);
    return true;
  }
  if (cmd === "corruptReply") {
    const prop = args.prop as number;
    corruptReplies.set(prop, (corruptReplies.get(prop) ?? 0) + 1);
    return true;
  }
  if (cmd === "corruptRecord") {
    corruptRecords.push({ whileHeld: !!args.whileHeld });
    return true;
  }
  if (cmd === "lateUnderruns") return (lateUnderruns = true);
  if (cmd === "holdReply") {
    const h = holdReplies.get(args.prop as number);
    holdReplies.set(args.prop as number, { count: (h?.count ?? 0) + 1, us: args.us as number });
    return true;
  }
  if (cmd === "stall") {
    Atomics.wait(nap, 0, 0, args.ms as number);
    return true;
  }
  if (cmd === "stallLoop") {
    deferred = [];
    for (const until = nowUs() + (args.ms as number) * 1000; nowUs() < until;) {
      const now = nowUs();
      lanes.forEach((l, i) => advance(l, i, now));
      serviceTriggers(now);
      Atomics.wait(nap, 0, 0, 0.02);
    }
    const pending = deferred;
    deferred = null;
    pending.forEach(send);
    return true;
  }
  if (cmd === "disarm") {
    disarm(nowUs());
    return true;
  }
  if (cmd === "quit") {
    running = false;
    return true;
  }
  return null;
}

port.postMessage({ ready: true, h0: h0.toString() });
while (running) {
  let n = 0;
  do {
    n = 0;
    try {
      n = readSync(fd, chunk);
    } catch (e) {
      // EIO: on Linux, nobody has the port open.
      if (!["EAGAIN", "EIO"].includes((e as NodeJS.ErrnoException).code!)) throw e;
    }
    if (n > 0) {
      const { packets, rest } = split(Buffer.concat([stream, chunk.subarray(0, n)]));
      stream = Buffer.from(rest);
      packets.forEach(handle);
    }
  } while (n > 0);
  const now = nowUs();
  loopGapUs = Math.max(loopGapUs, now - lastLoop);
  lastLoop = now;
  lanes.forEach((l, i) => advance(l, i, now));
  serviceTriggers(now);
  while (outbox.length && outbox[0].due <= now) send(outbox.shift()!.bytes);
  if (enabled && now - lastAckUs > LEASE_US) disarm(now);
  for (;;) {
    const message = receiveMessageOnPort(port);
    if (!message) break;
    const { id, cmd, ...args } = message.message as { id: number; cmd: string };
    port.postMessage({ id, result: query(cmd, args) });
  }
  Atomics.wait(nap, 0, 0, 0.02);
}
port.postMessage({ bye: true });
