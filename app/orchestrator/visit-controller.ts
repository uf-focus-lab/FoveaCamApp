// Copyright (c) 2026 Yuxuan Zhang. MIT license.
import { Protocol, type VisitStatus, type VisitEvent } from "core/Controller";
import { pipeline } from "./upload-pipeline";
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

export type { VisitStatus, VisitEvent };

enum Op { Status = 9, Begin, Data, Mark, Seal, Queue, Stop, Discard, Reuse }
const uploadWindow = 4;

export function isVisitEvent(packet: ArrayBuffer) {
  return Protocol.Visit.isEvent(packet);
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
  const read = () => send(link, Protocol.Visit.control(Op.Status));
  const reply = await read().catch(error => {
    if (!(error instanceof VisitAckTimeout) || error.op !== Op.Status) throw error;
    return read();
  });
  return Protocol.Visit.parseStatus(reply, Op.Status);
}

export function decodeVisitEvent(packet: ArrayBuffer): VisitEvent {
  return Protocol.Visit.parseEvent(packet);
}

function unsigned(value: number, max = 0xffffffff, min = 0) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new RangeError("Invalid visit wire value");
  return value;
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
  const { Visit, Limits } = Protocol;
  const packets = [Visit.begin(run, unsigned(visit, 0xffffffff, 1), predecessor,
    unsigned(startUs, Number.MAX_SAFE_INTEGER - duration, 1), duration,
    unsigned(toleranceUs, Limits.VISIT_MAX_TOLERANCE_US, 1),
    unsigned(samples.length, limits.maxSamples, 2), unsigned(markers.length, limits.maxMarkers, 1))];

  const cacheable = samples.length <= Limits.VISIT_CACHE_SAMPLES;
  let hit = cacheable ? cache.find(entry =>
    entry.frozen === samples && entry.bias === bias && entry.dv === dv) : undefined;
  let upload: PathData | undefined;
  if (!hit) {
    const rail = Math.min(dv, 2 * bias, 2 * (200 - bias));
    for (let first = 0; first < samples.length; first += Limits.VISIT_CHUNK_SAMPLES) {
      const count = Math.min(Limits.VISIT_CHUNK_SAMPLES, samples.length - first);
      const rows = new Uint32Array(count * 9);
      for (let i = 0; i < count; i++) {
        const { tOffsetUs, left, right } = samples[first + i];
        rows[9 * i] = unsigned(tOffsetUs, duration);
        if (![left.x, left.y, right.x, right.y].every(x => Number.isFinite(x) && Math.abs(x) <= rail))
          throw new RangeError("Visit would clip the commanded mirror position");
        rows.set(channels(left, bias, dv), i * 9 + 1);
        rows.set(channels(right, bias, dv), i * 9 + 5);
      }
      packets.push(Visit.data(run, visit, first, rows));
    }
    if (cacheable) {
      // Compare both eyes and timestamps after the run/visit key.
      const data = packets.slice(1).map(packet => Buffer.from(packet, Visit.keyBytes));
      hit = cache.find(entry => entry.data.length === data.length &&
        data.every((part, i) => part.equals(entry.data[i])));
      const frozen = Object.isFrozen(samples) && samples.every(p =>
        Object.isFrozen(p) && Object.isFrozen(p.left) && Object.isFrozen(p.right)) ? samples : undefined;
      if (!hit) upload = { data, frozen, bias, dv };
      else packets.length = 1;
    }
  }
  if (hit) packets.push(Visit.reuse(run, visit, hit.source, hit.digest));
  const closedAt = { L: 0, R: 0 };
  let previousOffset = 0;
  for (const [index, marker] of markers.entries()) {
    const offset = unsigned(marker.tOffsetUs, duration - 1, 1);
    const pulse = unsigned(marker.pulseUs, duration - offset - 1, 1);
    if (offset < previousOffset || !marker.cameras.length)
      throw new RangeError("Visit markers must be ordered by start time and target a camera");
    let mask = 0;
    for (const eye of marker.cameras) {
      if ((eye !== "L" && eye !== "R") || offset <= closedAt[eye])
        throw new RangeError("Invalid camera or overlapping visit markers on the same camera");
      mask |= eye === "L" ? 2 : 4;
      closedAt[eye] = offset + pulse;
    }
    packets.push(Visit.mark(run, visit, index, mask, offset, pulse));
    previousOffset = offset;
  }
  return { packets, digest: Visit.digest(packets), upload, reusedFrom: hit?.source };
}

export class MissedVisitDeadline extends Error {
  constructor(readonly status: VisitStatus, message = "Missed visit queue deadline") {
    super(message);
  }
}

function rejected(error: unknown, code: number) {
  return error instanceof Error && "code" in error && error.code === code;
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

  private async control(op: Op.Queue | Op.Seal | Op.Discard | Op.Stop, visit?: number, digest?: number) {
    const command = Protocol.Visit.control(op, this.run, visit, digest);
    return Protocol.Visit.parseStatus(await send(this.link, command), op);
  }

  private async uploadPacket(packet: ArrayBuffer) {
    const ack = new Uint8Array(await send(this.link, packet));
    const key = new Uint8Array(packet, 0, Protocol.Visit.keyBytes);
    if (ack.length !== key.length || key.some((byte, i) => byte !== ack[i]))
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
      const tail: (ArrayBuffer | Op.Seal)[] = packets.slice(1);
      tail.push(Op.Seal);
      let state: VisitStatus | undefined;
      await pipeline(tail, uploadWindow, async packet => {
        this.checkActive();
        if (packet === Op.Seal) state = await this.control(Op.Seal, turn.visit, digest);
        else await this.uploadPacket(packet);
      });
      this.checkActive();
      if (!state || state.run !== this.run || state.staged !== turn.visit) throw new Error("Visit seal mismatch");
      if (upload) {
        this.cache.push({ source: turn.visit, digest, ...upload });
        if (this.cache.length > Protocol.Limits.VISIT_CACHE_SLOTS) this.cache.shift();
      }
      this.upload = { bytes: packets.reduce((sum, p) => sum + p.byteLength, Protocol.Visit.sealBytes), reusedFrom };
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
          state = await this.control(Op.Discard, turn.visit);
        }
        if (this.expiredFirstRun(state, startUs) || (owned(state) && !state.staged))
          throw new MissedVisitDeadline(state, error.message);
      }
      const invalidStart = rejected(error, Protocol.RejectCode.Late);
      if (invalidStart || rejected(error, Protocol.RejectCode.Closed)) {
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
          const expired = rejected(error, Protocol.RejectCode.Late) ||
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
      return await this.control(Op.Discard, visit);
    } catch (error) {
      if (sealed?.visit === visit && rejected(error, Protocol.RejectCode.Closed)) {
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
        const state = await this.control(Op.Stop);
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
