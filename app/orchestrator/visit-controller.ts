// Copyright (c) 2026 Yuxuan Zhang. MIT license.
import { channels } from "@lib/controller-codec";
import type { PlannedVisit } from "@modules/multi-fovea/planner/loop";

export interface VisitTransport {
  bias: number;
  dv: number;
  /** Estimated current controller time from a calibrated host clock. */
  estimatedNowUs?(): number | undefined;
  /** Issue commands in wire order, even when multiple replies are outstanding. */
  send(packet: ArrayBuffer): Promise<ArrayBuffer>;
  subscribe(listener: (event: ArrayBuffer) => void): () => void;
}

export interface VisitStatus {
  directHandoff?: boolean;
  mirrorLead?: boolean;
  sampleCache?: boolean;
  run: number;
  active: number;
  queued: number;
  staged: number;
  finished: number;
  accepted: number;
  fault: number;
  nowUs: number;
  maxSamples: number;
  maxMarkers: number;
  maxDurationUs: number;
  events: number;
  pose: number[];
  closed: boolean;
  stopping: boolean;
}

export interface VisitEvent {
  kind: "started" | "finished" | "cancelled" | "fault" | "marker";
  run: number;
  visit: number;
  marker: number | null;
  atUs: number;
  status: number;
  frameId: number;
  triggerUs: number;
  triggerEndUs: number;
  edges: Partial<Record<"L" | "R", { riseUs: number; fallUs: number }>>;
  pose: number[];
  invalidReason?: string;
}

// SET CMD_TRAJECTORY, extension layout in firmware/include/Visit.h.
enum Op { Status = 9, Begin, Data, Mark, Seal, Queue, Stop, Discard, Reuse }
const eventKinds = ["started", "finished", "cancelled", "fault", "marker"] as const;
const uploadWindow = 4;
const us = (data: DataView, at: number) => Number(data.getBigUint64(at, true));
function pose(data: DataView, at: number) {
  return Array.from({ length: 8 }, (_, i) => data.getUint16(at + 2 * i, true));
}

function statusOf(reply: ArrayBuffer, op: Op): VisitStatus {
  const data = new DataView(reply);
  if (reply.byteLength !== 64 || data.getUint8(0) !== op || data.getUint8(1) !== 1)
    throw new Error("Incompatible visit controller reply");
  const flags = data.getUint8(2);
  return {
    closed: !!(flags & 1), stopping: !!(flags & 2), directHandoff: !!(flags & 4),
    mirrorLead: !!(flags & 8), sampleCache: !!(flags & 16), fault: data.getUint8(3),
    run: data.getUint32(4, true), active: data.getUint32(8, true), queued: data.getUint32(12, true),
    staged: data.getUint32(16, true), finished: data.getUint32(20, true), accepted: data.getUint32(24, true),
    events: data.getUint32(28, true), nowUs: us(data, 32),
    maxSamples: data.getUint16(40, true), maxMarkers: data.getUint8(42),
    maxDurationUs: data.getUint32(44, true), pose: pose(data, 48),
  };
}

export function isVisitEvent(packet: ArrayBuffer) {
  return packet.byteLength === 88 && new Uint8Array(packet)[0] === 0xf0;
}

class VisitAckTimeout extends Error {
  constructor(readonly op: Op) {
    super(`Visit acknowledgement timeout (${Op[op].toUpperCase()})`);
  }
}

// The serial device's orphan sweep takes seconds. Bound the caller's wait and
// use STATUS to reconcile an uncertain reservation on the same ordered link.
async function send(link: VisitTransport, packet: ArrayBuffer) {
  const op = new Uint8Array(packet)[0];
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      link.send(packet),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new VisitAckTimeout(op)), 100);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function probeVisits(link: VisitTransport): Promise<VisitStatus> {
  const read = () => send(link, new Uint8Array([Op.Status, 1]).buffer);
  const reply = await read().catch(error => {
    if (!(error instanceof VisitAckTimeout) || error.op !== Op.Status) throw error;
    return read();
  });
  return statusOf(reply, Op.Status);
}

export function decodeVisitEvent(packet: ArrayBuffer): VisitEvent {
  const data = new DataView(packet);
  if (!isVisitEvent(packet) || !eventKinds[data.getUint8(1)])
    throw new Error("Invalid visit event");
  const edges: VisitEvent["edges"] = {};
  const marker = data.getUint8(3);
  for (const [i, eye] of (["L", "R"] as const).entries()) {
    const riseUs = us(data, 40 + 16 * i);
    const fallUs = us(data, 48 + 16 * i);
    if (riseUs || fallUs) edges[eye] = { riseUs, fallUs };
  }
  return {
    kind: eventKinds[data.getUint8(1)], status: data.getUint8(2), marker: marker === 255 ? null : marker,
    run: data.getUint32(4, true), visit: data.getUint32(8, true), frameId: data.getUint32(12, true),
    atUs: us(data, 16), triggerUs: us(data, 24), triggerEndUs: us(data, 32), edges, pose: pose(data, 72),
  };
}

function unsigned(value: number, max = 0xffffffff, min = 0) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new RangeError("Invalid visit wire value");
  return value;
}

function request(op: Op, run: number, visit = 0, size = 9) {
  const packet = new DataView(new ArrayBuffer(size));
  packet.setUint8(0, op);
  packet.setUint32(1, unsigned(run, 0xffffffff, 1), true);
  if (size >= 9) packet.setUint32(5, unsigned(visit, 0xffffffff, 1), true);
  return packet;
}

/** The wire uploader uses only geometry, scheduled markers and the visit ID. */
export type VisitProgram = {
  visit: number;
  schedule: Pick<PlannedVisit["schedule"], "startUs" | "endUs" | "markers">;
  motion: { samples: readonly Pick<PlannedVisit["motion"]["samples"][number], "tOffsetUs" | "left" | "right">[] };
};

type PathData = {
  data: Buffer[];
  frozen?: VisitProgram["motion"]["samples"];
  bias: number;
  dv: number;
};
type CachedPath = PathData & { source: number; digest: number };

function encode(turn: VisitProgram, run: number, predecessor: number, startUs: number, toleranceUs: number,
                { bias, dv }: VisitTransport, limits: VisitStatus, cache: CachedPath[]) {
  const { visit, schedule, motion: { samples } } = turn;
  const { markers } = schedule;
  const duration = unsigned(schedule.endUs - schedule.startUs, limits.maxDurationUs, 1);
  const packets: ArrayBuffer[] = [];
  const begin = request(Op.Begin, run, visit, 30);
  begin.setUint32(9, unsigned(predecessor), true);
  begin.setBigUint64(13, BigInt(unsigned(startUs, Number.MAX_SAFE_INTEGER - duration, 1)), true);
  begin.setUint32(21, duration, true);
  begin.setUint16(25, unsigned(toleranceUs, 5000, 1), true);
  begin.setUint16(27, unsigned(samples.length, limits.maxSamples, 2), true);
  begin.setUint8(29, unsigned(markers.length, limits.maxMarkers, 1));
  packets.push(begin.buffer);

  const cacheable = limits.sampleCache && samples.length <= 512;
  let hit = cacheable ? cache.find(entry =>
    entry.frozen === samples && entry.bias === bias && entry.dv === dv) : undefined;
  let upload: PathData | undefined;
  if (!hit) {
    const rail = Math.min(dv, 2 * bias, 2 * (200 - bias));
    for (let first = 0; first < samples.length; first += 11) {
      const count = Math.min(11, samples.length - first);
      const data = request(Op.Data, run, visit, 12 + count * 20);
      data.setUint16(9, first, true);
      data.setUint8(11, count);
      for (let i = 0; i < count; i++) {
        const { tOffsetUs, left, right } = samples[first + i];
        const base = 12 + 20 * i;
        data.setUint32(base, unsigned(tOffsetUs, duration), true);
        if (![left.x, left.y, right.x, right.y].every(x => Number.isFinite(x) && Math.abs(x) <= rail))
          throw new RangeError("Visit would clip the commanded mirror position");
        const values = [...channels(left, bias, dv), ...channels(right, bias, dv)];
        values.forEach((v, j) => data.setUint16(base + 4 + j * 2, v, true));
      }
      packets.push(data.buffer);
    }
    if (cacheable) {
      // Compare both eyes and timestamps after the run/visit key.
      const data = packets.slice(1).map(packet => Buffer.from(packet, 9));
      hit = cache.find(entry => entry.data.length === data.length &&
        data.every((part, i) => part.equals(entry.data[i])));
      const frozen = Object.isFrozen(samples) && samples.every(p =>
        Object.isFrozen(p) && Object.isFrozen(p.left) && Object.isFrozen(p.right)) ? samples : undefined;
      if (!hit) upload = { data, frozen, bias, dv };
      else packets.length = 1;
    }
  }
  if (hit) {
    const ref = request(Op.Reuse, run, visit, 17);
    ref.setUint32(9, hit.source, true);
    ref.setUint32(13, hit.digest, true);
    packets.push(ref.buffer);
  }
  for (const [index, marker] of markers.entries()) {
    const mark = request(Op.Mark, run, visit, 19);
    mark.setUint8(9, index);
    mark.setUint8(10, marker.cameras.reduce((mask, eye) => mask | (eye === "L" ? 2 : 4), 0));
    mark.setUint32(11, unsigned(marker.tOffsetUs, duration), true);
    mark.setUint32(15, unsigned(marker.pulseUs, duration, 1), true);
    packets.push(mark.buffer);
  }
  let digest = 0x811c9dc5;
  for (const packet of packets)
    for (const byte of new Uint8Array(packet)) digest = Math.imul(digest ^ byte, 0x01000193);
  return { packets, digest: digest >>> 0, upload, reusedFrom: hit?.source };
}

export class MissedVisitDeadline extends Error {
  constructor(readonly status: VisitStatus, message = "Missed visit queue deadline") {
    super(message);
  }
}

function runUnavailable(error: unknown) {
  return error instanceof Error && error.message === "Visit run unavailable";
}

export class VisitController {
  private readonly cache: CachedPath[] = [];
  private upload?: { bytes: number; reusedFrom?: number };

  get lastUpload() { return this.upload; }
  private readonly unsubscribe: () => void;
  private sealed?: { visit: number; digest: number; startUs: number };
  private limits?: VisitStatus;
  private busy = false;
  private stopped = false;
  private stopResult?: Promise<VisitStatus>;
  private uncertain = false;

  constructor(private readonly link: VisitTransport, readonly run: number, onEvent: (event: VisitEvent) => void) {
    unsigned(run, 0xffffffff, 1);
    this.unsubscribe = link.subscribe(packet => {
      const event = decodeVisitEvent(packet);
      if (event.run === run) onEvent(event);
    });
  }

  async status(): Promise<VisitStatus> {
    const result = await probeVisits(this.link);
    this.limits = result;
    return result;
  }

  private async control(op: Op.Queue | Op.Seal, visit: number, digest: number) {
    const command = request(op, this.run, visit, 13);
    command.setUint32(9, digest, true);
    return statusOf(await send(this.link, command.buffer), op);
  }

  private async uploadPacket(packet: ArrayBuffer) {
    const ack = new Uint8Array(await send(this.link, packet));
    const key = new Uint8Array(packet, 0, 9);
    if (ack.length !== 9 || key.some((byte, i) => byte !== ack[i]))
      throw new Error("Visit upload acknowledgement mismatch");
  }

  private checkActive() {
    if (this.stopped) throw new DOMException("Visit session stopped", "AbortError");
  }

  private check() {
    this.checkActive();
    if (this.busy || this.uncertain) throw new Error("Visit reservation pending");
  }

  private expiredFirstRun(state: VisitStatus, startUs: number) {
    return state.run === this.run && state.closed && !state.stopping && !state.fault &&
      !state.accepted && !state.active && !state.staged && !state.queued && state.nowUs >= startUs;
  }

  async stage(turn: VisitProgram, predecessor: number, startUs: number, toleranceUs: number,
              beforeBegin?: () => void) {
    this.check();
    this.busy = true;
    try {
      const limits = this.limits ?? await this.status();
      const { packets, digest, upload, reusedFrom } = encode(turn, this.run, predecessor, startUs, toleranceUs, this.link, limits, this.cache);
      this.sealed = undefined;
      this.checkActive();
      beforeBegin?.();
      await this.uploadPacket(packets[0]);
      // SEAL checks the complete digest before the bank can be queued. Send it
      // in the same ordered window as the trailing DATA and MARK packets.
      let cursor = 1;
      let state: VisitStatus | undefined;
      let failure: { index: number; error: unknown } | undefined;
      const fail = (index: number, error: unknown) => {
        if (!failure || index < failure.index) failure = { index, error };
      };
      const worker = async () => {
        while (!failure && cursor <= packets.length) {
          const index = cursor++;
          try {
            this.checkActive();
            if (index === packets.length) state = await this.control(Op.Seal, turn.visit, digest);
            else await this.uploadPacket(packets[index]);
          } catch (error) {
            fail(index, error);
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(uploadWindow, packets.length) }, worker));
      if (failure) throw failure.error;
      this.checkActive();
      if (!state || state.run !== this.run || state.staged !== turn.visit) throw new Error("Visit seal mismatch");
      if (upload) {
        this.cache.push({ source: turn.visit, digest, ...upload });
        if (this.cache.length > 6) this.cache.shift();
      }
      this.upload = { bytes: packets.reduce((sum, p) => sum + p.byteLength, 13), reusedFrom };
      this.sealed = { visit: turn.visit, digest, startUs };
      return state;
    } catch (error) {
      // A lost SEAL reply can leave the firmware's FIFO one insertion ahead.
      this.cache.length = 0;
      if (error instanceof VisitAckTimeout && error.op === Op.Begin) {
        this.checkActive();
        let state = await this.status();
        this.checkActive();
        const owned = (s: VisitStatus) => s.run === this.run && s.accepted === predecessor &&
          !s.queued && !s.closed && !s.stopping && !s.fault && (!s.active || s.active === predecessor);
        if (owned(state) && state.staged === turn.visit) {
          const discard = request(Op.Discard, this.run, turn.visit);
          state = statusOf(await send(this.link, discard.buffer), Op.Discard);
        }
        if (this.expiredFirstRun(state, startUs) || (owned(state) && !state.staged))
          throw new MissedVisitDeadline(state, error.message);
      }
      const invalidStart = error instanceof Error && error.message === "Invalid visit start";
      if (invalidStart || runUnavailable(error)) {
        const state = await this.status();
        if (this.expiredFirstRun(state, startUs) ||
            (invalidStart && state.nowUs >= startUs && !state.staged && !state.queued))
          throw new MissedVisitDeadline(state, "Missed visit upload deadline");
      }
      throw error;
    } finally {
      this.busy = false;
    }
  }

  async queue(visit: number) {
    this.check();
    if (visit !== this.sealed?.visit) throw new Error("Visit was not sealed");
    const { digest, startUs } = this.sealed;
    this.busy = true;
    try {
      let state: VisitStatus;
      try {
        state = await this.control(Op.Queue, visit, digest);
        if (state.run !== this.run || state.accepted !== visit) throw new Error("Visit acceptance mismatch");
      } catch (error) {
        this.uncertain = true;
        try {
          state = await this.status();
        } catch (failure) {
          await this.stop().catch(() => {});
          throw new AggregateError([error, failure], "Unknown visit reservation, stop requested");
        }
        if (state.run !== this.run) throw error;
        this.uncertain = false;
        if (state.accepted !== visit) {
          if (this.expiredFirstRun(state, startUs)) {
            this.sealed = undefined;
            throw new MissedVisitDeadline(state);
          }
          const expired = error instanceof Error && error.message === "Missed visit queue deadline" ||
            error instanceof VisitAckTimeout && error.op === Op.Queue && state.nowUs >= startUs;
          if (expired && state.staged === visit && !state.queued && !state.closed && !state.stopping && !state.fault)
            throw new MissedVisitDeadline(state);
          throw error;
        }
      }
      this.sealed = undefined;
      return state;
    } finally {
      this.busy = false;
    }
  }

  async discard(visit: number) {
    this.check();
    const sealed = this.sealed;
    this.sealed = undefined;
    try {
      return statusOf(await send(this.link, request(Op.Discard, this.run, visit).buffer), Op.Discard);
    } catch (error) {
      if (sealed?.visit === visit && runUnavailable(error)) {
        const state = await this.status();
        if (this.expiredFirstRun(state, sealed.startUs)) return state;
      }
      throw error;
    }
  }

  stop() {
    this.stopped = true;
    // A failed QUEUE reconciliation and rolling cleanup can both request STOP.
    return this.stopResult ??= this.stopRun();
  }

  private async stopRun() {
    for (let attempt = 0; ; attempt++) {
      try {
        const state = statusOf(await send(this.link, request(Op.Stop, this.run, 0, 5).buffer), Op.Stop);
        if (state.run !== this.run || (!state.closed && !state.stopping))
          throw new Error("Visit stop acknowledgement mismatch");
        return state;
      } catch (error) {
        const state = await this.status();
        if (state.run !== this.run) throw error;
        if (state.closed || state.stopping) return state;
        if (attempt || !(error instanceof VisitAckTimeout) || error.op !== Op.Stop) throw error;
      }
    }
  }

  dispose() {
    this.stopped = true;
    this.unsubscribe();
  }
}
