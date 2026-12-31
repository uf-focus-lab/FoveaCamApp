// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The controller's calibration store: manifest and records, BIND with the
// open cameras, validity, writers, serial reassignment and the host copy.
// spec: docs/spec/orchestration/calibration-store.md

import type { BindReply, ControllerState, Device, StoreReply } from "core/Controller";
import {
  ROLES,
  SLOTS,
  decodeRecord,
  encodeRecord,
  slotOf,
  type BindingPayload,
  type CameraRole,
  type DecodedRecord,
  type RecordInput,
  type RecordStatus,
} from "@lib/calibration-codec";
import {
  UNKNOWN_VALIDITY,
  calibrationValidity,
  type BindResult,
  type BindState,
  type CalibrationValidity,
  type LastSeen,
} from "@lib/controller-calibration";
import { canonicalize, stableHash } from "@lib/calibration-records";
import { ConnectorError } from "@lib/connector/types";

export const STORE_CHUNK_BYTES = 224;
export const STORE_FORMAT_MAGIC = 0x464d5421;
const DEFAULT_INTERVAL_MS = { commit: 100, bind: 100 };

/** What the store needs from the connected controller. */
export interface StoreController {
  readonly device: Pick<Device, "store" | "bind" | "state">;
  readonly serialNumber?: string;
  readonly connected: boolean;
  readonly enabled: boolean;
}

/** Every record the host has seen, per controller serial: record bytes in
 *  base64 by record ID. */
export interface HostCopy {
  load(controller: string): Promise<Record<string, string>>;
  save(controller: string, records: Record<string, string>): Promise<void>;
  /** The ID of the binding it was last seen with; null in a copy of before this was kept. */
  loadLastBinding(controller: string): Promise<string | null>;
  saveLastBinding(controller: string, id: string): Promise<void>;
  saveLastSeen(controller: string, seen: LastSeen): Promise<void>;
  /** What the controller has not taken yet; null when nothing waits. */
  loadPending(controller: string): Promise<PendingWrites | null>;
  savePending(controller: string, writes: PendingWrites | null): Promise<void>;
}
/** Deferred records as the host keeps them: bytes in base64. */
export type PendingWrites = { records: string[]; serials: Partial<Record<CameraRole, number>> };

export type StoredRecord = {
  index: number;
  kind: DecodedRecord["header"]["kind"];
  subject: DecodedRecord["header"]["subject"];
  schema: number;
  id: string;
  cameraSerial: number;
  status: RecordStatus | "unknown";
  /** Named by the binding record. */
  bound: boolean;
  /** Present in the host copy. */
  hostCopy: boolean;
  decoded: DecodedRecord | null;
};

export type RoleBinding = {
  role: CameraRole;
  /** Serial in the binding record. */
  bound: number | null;
  /** Serial of the open camera sent with the last BIND. */
  open: number | null;
  result: BindResult | null;
  reassigned: boolean;
};

export type StoreSnapshot = {
  revision: number;
  digest: number;
  safeMode: boolean;
  storeIgnored: boolean;
  records: StoredRecord[];
  binding: { revision: number; reassigned: number; roles: RoleBinding[] } | null;
  validity: CalibrationValidity;
  /** Records waiting for the drivers to be disabled. */
  pending: number;
};

/** Records a save could not write while the drivers were on, the latest per
 *  kind and subject, with the cameras they belong to. */
export type DeferredWrites = {
  records: Map<number, RecordInput>;
  serials: Partial<Record<CameraRole, number>>;
};

export type StoreOptions = {
  hostCopy: HostCopy;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  intervalsMs?: { commit: number; bind: number };
};

const u16 = (v: number) => [v & 0xff, (v >>> 8) & 0xff];
const u32 = (v: number) => [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];
const toBase64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
const fromBase64 = (text: string) => new Uint8Array(Buffer.from(text, "base64"));
export const recordToText = (record: RecordInput) => toBase64(encodeRecord(record));
/** Null when the bytes are not a good record. */
export function recordFromText(text: string): RecordInput | null {
  const { header: { kind, subject, id, cameraSerial }, payload, status } = decodeRecord(fromBase64(text));
  return status === "ok" ? ({ kind, subject, id, cameraSerial, payload } as RecordInput) : null;
}
const isThrottled = (e: unknown) => (e as { status?: string })?.status === "Throttled";
const isStale = (e: unknown) => (e as { status?: string })?.status === "Stale";
const isBusy = (e: unknown) => (e as { status?: string })?.status === "Busy";

/** The ID of a record without a host counterpart: the same hashing rule as
 *  host records, over its kind, subject and payload. */
export function derivedRecordId(input: Omit<RecordInput, "id" | "cameraSerial">): Promise<string> {
  return stableHash(canonicalize({ kind: input.kind, subject: input.subject, payload: input.payload }));
}

export class ControllerStore {
  private readonly hostCopy: HostCopy;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly intervals: { commit: number; bind: number };
  private chain: Promise<unknown> = Promise.resolve();
  private lastCommitAt = -Infinity;
  private lastBindAt = -Infinity;
  private revision: number | null = null;
  private digest: number | null = null;
  private flags = { safeMode: false, storeIgnored: false };
  private records: StoredRecord[] = [];
  private bindState: BindState | null = null;
  private deferred: DeferredWrites = { records: new Map(), serials: {} };
  /** Why the last try to write the waiting records failed. */
  private refusal: { code: string; message: string } | null = null;
  /** The controller got another set, not from here, after records began to wait. */
  private overtaken = false;
  private listeners = new Set<() => void>();

  constructor(readonly controller: StoreController, opts: StoreOptions) {
    this.hostCopy = opts.hostCopy;
    this.now = opts.now ?? (() => performance.now());
    this.sleep = opts.sleep ?? (ms => new Promise(r => setTimeout(r, ms)));
    this.intervals = opts.intervalsMs ?? DEFAULT_INTERVAL_MS;
  }

  /** What the host files this controller's records under. */
  get key(): string {
    return this.controller.serialNumber ?? "unknown";
  }

  /** Runs after every change of the snapshot. */
  onChange(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  private changed(): void {
    this.listeners.forEach(cb => cb());
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn);
    this.chain = run.catch(() => {});
    return run;
  }

  // ---- reading ---------------------------------------------------------------

  /** Reads STATE; lists the manifest and reads every record when the store
   *  revision or manifest digest is new (always with `force`). */
  sync(force = false): Promise<StoreSnapshot> {
    return this.serial(() => this.syncNow(force));
  }

  private async syncNow(force: boolean, attempt = 0): Promise<StoreSnapshot> {
    const state: ControllerState = await this.controller.device.state();
    this.flags = { safeMode: state.safeMode, storeIgnored: state.storeIgnored };
    if (!force && state.storeRevision === this.revision && state.manifestDigest === this.digest) return this.snapshot();
    try {
      const { revision, digest, entries } = await this.list();
      const records: StoredRecord[] = [];
      const raw = new Map<string, Uint8Array>();
      for (const [index, entry] of entries.entries()) {
        const bytes = await this.read(revision, index);
        const decoded = decodeRecord(bytes);
        raw.set(entry.id, bytes);
        records.push({
          index,
          kind: entry.kind as StoredRecord["kind"],
          subject: entry.subject as StoredRecord["subject"],
          schema: entry.schema,
          id: entry.id,
          cameraSerial: entry.cameraSerial,
          status: entry.status === "unknown" ? "unknown" : decoded.status === "ok" ? entry.status : decoded.status,
          bound: false,
          hostCopy: false,
          decoded,
        });
      }
      this.revision = revision;
      this.digest = digest;
      this.records = records;
      await this.mirror(records, raw);
      this.changed();
      return this.snapshot();
    } catch (e) {
      if (isStale(e) && attempt < 2) return this.syncNow(true, attempt + 1);
      throw e;
    }
  }

  private async list() {
    const entries: Extract<StoreReply, { op: "list" }>["entries"] = [];
    let revision = 0;
    let digest = 0;
    for (let first = 0; ; ) {
      const reply = await this.controller.device.store("list", Uint8Array.of(first));
      if (reply.op !== "list") throw new Error("STORE LIST answered with another operation");
      revision = reply.revision;
      digest = reply.digest;
      entries.push(...reply.entries);
      first += reply.entries.length;
      if (!reply.entries.length || first >= reply.total) return { revision, digest, entries };
    }
  }

  private async read(revision: number, index: number): Promise<Uint8Array> {
    const chunks: Uint8Array[] = [];
    let offset = 0;
    for (;;) {
      const reply = await this.controller.device.store("read", Uint8Array.of(...u32(revision), index, ...u16(offset)));
      if (reply.op !== "read") throw new Error("STORE READ answered with another operation");
      const chunk = new Uint8Array(reply.bytes);
      chunks.push(chunk);
      offset += chunk.byteLength;
      if (!chunk.byteLength || offset >= reply.total) break;
    }
    const out = new Uint8Array(offset);
    let at = 0;
    for (const c of chunks) {
      out.set(c, at);
      at += c.byteLength;
    }
    return out;
  }

  private async mirror(records: StoredRecord[], raw: Map<string, Uint8Array>): Promise<void> {
    const copy = await this.hostCopy.load(this.key);
    let changed = false;
    for (const r of records) {
      const bytes = raw.get(r.id), text = bytes && toBase64(bytes);
      // A binding keeps its ID over revisions, steering over drifts: the newest bytes count.
      if (r.status !== "ok" || !text || copy[r.id] === text) continue;
      copy[r.id] = text;
      changed = true;
    }
    if (changed) await this.hostCopy.save(this.key, copy);
    for (const r of records) r.hostCopy = !!copy[r.id];
    const binding = records.find(r => r.kind === "binding" && r.status === "ok");
    if (binding) {
      const last = await this.hostCopy.loadLastBinding(this.key);
      const waiting = [...this.deferred.records], { records: ids } = binding.decoded!.payload as BindingPayload;
      this.overtaken = !!last && last !== binding.id && waiting.some(([slot, r]) => ids[slot] !== r.id);
      if (!this.overtaken && last !== binding.id) await this.hostCopy.saveLastBinding(this.key, binding.id);
    } else this.overtaken = false;
  }

  // ---- binding -----------------------------------------------------------------

  /** BIND with the cameras open as L, R and C (0 for a missing one). */
  bind(serials: Record<CameraRole, number | null>): Promise<StoreSnapshot> {
    return this.serial(() => this.bindNow(serials));
  }

  private async bindNow(serials: Record<CameraRole, number | null>, reassign?: CameraRole): Promise<StoreSnapshot> {
    const sent = { L: serials.L ?? 0, R: serials.R ?? 0, C: serials.C ?? 0 };
    const request = {
      serials: [sent.L, sent.R, sent.C] as [number, number, number],
      ...(reassign ? { reassign: true, role: reassign } : {}),
    };
    const reply = await this.paced("bind", () => this.controller.device.bind(request));
    if (!reassign) this.bindState = bindState(sent, reply);
    this.changed();
    return this.snapshot();
  }

  /** Writes `serial` as the binding's camera for `role` while disabled; the
   *  controller raises the binding revision and marks the role reassigned. */
  reassign(role: CameraRole, serial: number): Promise<StoreSnapshot> {
    return this.serial(async () => {
      this.requireWritable();
      if (!(serial > 0)) throw new RangeError("A camera serial is a positive number");
      const open = { ...(this.bindState?.serials ?? { L: 0, R: 0, C: 0 }), [role]: serial };
      await this.bindNow(open, role);
      await this.syncNow(true);
      return this.bindNow(open);
    });
  }

  // ---- writing -----------------------------------------------------------------

  private requireWritable(): void {
    if (!this.controller.connected) throw new Error("Controller not connected");
    if (this.controller.enabled) throw new Error("Disable the mirror output before writing calibration to the controller");
    if (this.flags.safeMode) throw new Error("The controller is in safe mode and refuses store writes");
    if (this.flags.storeIgnored) throw new Error("The controller ignores its store after repeated watchdog resets");
  }

  private async paced<T>(kind: "commit" | "bind", request: () => Promise<T>): Promise<T> {
    const interval = this.intervals[kind];
    const lastAt = () => (kind === "commit" ? this.lastCommitAt : this.lastBindAt);
    const mark = () => {
      if (kind === "commit") this.lastCommitAt = this.now();
      else this.lastBindAt = this.now();
    };
    for (let attempt = 0; ; attempt++) {
      const wait = lastAt() + interval - this.now();
      if (wait > 0) await this.sleep(wait);
      try {
        const reply = await request();
        mark();
        return reply;
      } catch (e) {
        mark();
        if (!isThrottled(e) || attempt >= 2) throw e;
      }
    }
  }

  private async commit(record: Uint8Array): Promise<void> {
    const device = this.controller.device;
    for (let offset = 0; offset < record.byteLength; offset += STORE_CHUNK_BYTES) {
      const chunk = record.subarray(offset, offset + STORE_CHUNK_BYTES);
      await device.store("write", Uint8Array.of(...u16(offset), chunk.byteLength, ...chunk));
    }
    await this.paced("commit", () => device.store("commit", Uint8Array.of(...u16(record.byteLength))));
  }

  private currentBinding(): BindingPayload | null {
    const r = this.records.find(r => r.kind === "binding" && r.status === "ok");
    return (r?.decoded?.payload as BindingPayload | undefined) ?? null;
  }

  /** Stores calibration results and a binding that names them, while
   *  disabled. Each record replaces the stored one of its kind and subject.
   *  `serials` are the cameras the results belong to. */
  save(records: RecordInput[], serials?: Partial<Record<CameraRole, number>>): Promise<StoreSnapshot> {
    return this.serial(() => this.saveNow(records, serials));
  }

  /** Saves now, or while the drivers are on keeps the records for the next
   *  `flush`. */
  saveOrDefer(records: RecordInput[], serials?: Partial<Record<CameraRole, number>>): Promise<"saved" | "pending"> {
    return this.serial(async () => {
      checkSaveable(records);
      if (this.controller.connected && this.controller.enabled) return this.defer({ records: bySlot(records), serials: serials ?? {} });
      try {
        await this.saveNow(records, serials);
        return "saved";
      } catch (e) {
        if (!isBusy(e)) throw e;
        return this.defer({ records: bySlot(records), serials: serials ?? {} });
      }
    });
  }

  /** Writes the deferred records while the drivers are off; they stay
   *  pending until their binding is committed. `replaceNewer`: also over a
   *  set the controller got from elsewhere meanwhile. */
  flush({ replaceNewer = false } = {}): Promise<void> {
    return this.serial(async () => {
      if (!this.deferred.records.size || !this.controller.connected || this.controller.enabled) return;
      try {
        await this.syncNow(false);
        if (this.overtaken && !replaceNewer) throw new ConnectorError("newer_on_controller", "The controller holds a calibration from elsewhere, newer than the one that waits here.");
        await this.saveNow([]);
      } catch (e) {
        this.refusal = { code: e instanceof ConnectorError ? e.code : "store_refused", message: String((e as Error)?.message ?? e) };
        this.changed();
        throw e;
      }
    });
  }

  get pending(): number {
    return this.deferred.records.size;
  }

  get lastRefusal(): { code: string; message: string } | null {
    return this.refusal;
  }

  /** The record that waits for a slot. */
  waiting(slot: number): RecordInput | null {
    return this.deferred.records.get(slot) ?? null;
  }

  /** Takes up what waits in the host copy: from an earlier connection or
   *  process, or written there with the host's own records. */
  resume(): Promise<void> {
    return this.serial(async () => {
      const left = await this.hostCopy.loadPending(this.key);
      this.deferred = { records: bySlot((left?.records ?? []).map(recordFromText).filter(r => r !== null)), serials: { ...left?.serials } };
      this.refusal = null;
      this.changed();
    });
  }

  private async defer(writes: DeferredWrites): Promise<"pending"> {
    this.deferred = {
      records: new Map([...this.deferred.records, ...writes.records]),
      serials: { ...this.deferred.serials, ...writes.serials },
    };
    await this.keepPending();
    this.changed();
    return "pending";
  }

  private keepPending(): Promise<void> {
    const { records, serials } = this.deferred;
    return this.hostCopy.savePending(this.key, records.size ? { records: [...records.values()].map(recordToText), serials } : null);
  }

  /** Writes the waiting records too: a set is never stored in parts. */
  private async saveNow(saved: RecordInput[], newer?: Partial<Record<CameraRole, number>>): Promise<StoreSnapshot> {
    const records = [...new Map([...this.deferred.records, ...bySlot(saved)]).values()], serials = { ...this.deferred.serials, ...newer };
    this.requireWritable();
    checkSaveable(records);
    await this.syncNow(false);
    const previous = this.currentBinding();
    const ids = previous ? [...previous.records] : SLOTS.map(() => null as string | null);
    const bound = previous ? [...previous.serials] : [0, 0, 0];
    const open = this.bindState?.serials;
    for (const [i, role] of ROLES.entries()) {
      const serial = serials?.[role] ?? (records.find(r => r.subject === role)?.cameraSerial || open?.[role]);
      if (serial) bound[i] = serial;
    }
    for (const r of records) {
      await this.commit(encodeRecord(r));
      ids[slotOf(r.kind, r.subject)] = r.id;
    }
    const payload: BindingPayload = {
      serials: bound as [number, number, number],
      revision: 0,
      reassigned: 0,
      records: ids,
    };
    const id = await derivedRecordId({ kind: "binding", subject: "rig", payload: { ...payload, revision: 0 } });
    await this.commit(encodeRecord({ kind: "binding", subject: "rig", id, cameraSerial: 0, payload }));
    this.refusal = null;
    this.overtaken = false;
    if (this.deferred.records.size) {
      this.deferred = { records: new Map(), serials: {} };
      await this.keepPending();
    }
    await this.syncNow(true);
    return open ? this.bindNow(open) : this.snapshot();
  }

  /** Writes back the binding the controller was last seen with and the records
   *  it names, while disabled. Revisions do not tell: a format restarts them. */
  restore(): Promise<StoreSnapshot> {
    return this.serial(async () => {
      this.requireWritable();
      const copy = await this.hostCopy.load(this.key);
      const decoded = Object.values(copy).map(text => decodeRecord(fromBase64(text))).filter(r => r.status === "ok");
      const last = await this.hostCopy.loadLastBinding(this.key), bindings = decoded.filter(r => r.header.kind === "binding");
      const binding = bindings.find(r => r.header.id === last) ?? bindings.sort((a, b) => (b.payload as BindingPayload).revision - (a.payload as BindingPayload).revision)[0];
      if (!binding) throw new Error("No host copy of a binding for this controller");
      const named = (binding.payload as BindingPayload).records;
      const missing: string[] = [];
      for (const [slot, id] of named.entries()) {
        if (!id) continue;
        const [kind, subject] = SLOTS[slot]!;
        const record = decoded.find(r => r.header.id === id && r.header.kind === kind && r.header.subject === subject);
        if (!record) {
          missing.push(id);
          continue;
        }
        await this.commit(encodeRecord({ ...record.header, payload: record.payload! } as RecordInput));
      }
      if (missing.length) throw new Error(`The host copy lacks ${missing.length} record(s) the binding names`);
      await this.commit(encodeRecord({ ...binding.header, payload: binding.payload! } as RecordInput));
      await this.syncNow(true);
      const open = this.bindState?.serials;
      return open ? this.bindNow(open) : this.snapshot();
    });
  }

  /** Erases the store while disabled. */
  format(): Promise<StoreSnapshot> {
    return this.serial(async () => {
      if (!this.controller.connected) throw new Error("Controller not connected");
      if (this.controller.enabled) throw new Error("Disable the mirror output before formatting the store");
      await this.paced("commit", () => this.controller.device.store("format", Uint8Array.of(...u32(STORE_FORMAT_MAGIC))));
      await this.syncNow(true);
      const open = this.bindState?.serials;
      return open ? this.bindNow(open) : this.snapshot();
    });
  }

  // ---- status ------------------------------------------------------------------

  snapshot(): StoreSnapshot {
    const binding = this.currentBinding();
    const named = new Set(binding?.records.filter((id): id is string => !!id));
    const records = this.records.map(r => ({ ...r, bound: r.kind !== "binding" && named.has(r.id) }));
    const bind = this.bindState;
    const validity =
      this.revision === null
        ? UNKNOWN_VALIDITY
        : calibrationValidity({
            storeIgnored: this.flags.storeIgnored,
            entries: records.map(r => ({ kind: r.kind, subject: r.subject, id: r.id, schema: r.schema, status: r.status })),
            binding,
            bind,
          });
    return {
      revision: this.revision ?? 0,
      digest: this.digest ?? 0,
      safeMode: this.flags.safeMode,
      storeIgnored: this.flags.storeIgnored,
      records,
      binding: binding
        ? {
            revision: bind?.revision ?? binding.revision,
            reassigned: bind?.reassigned ?? binding.reassigned,
            roles: ROLES.map((role, i) => ({
              role,
              bound: binding.serials[i] || null,
              open: bind?.serials[role] || null,
              result: bind?.results[i] ?? null,
              reassigned: !!((bind?.reassigned ?? binding.reassigned) & (1 << i)),
            })),
          }
        : null,
      validity,
      pending: this.deferred.records.size,
    };
  }

  /** The decoded payloads of the valid stored calibration by slot, or null
   *  while it is not valid. Waiting records already stand in their slots, so
   *  that every app uses one set; Mirror records count once written. */
  validRecords(): Map<number, DecodedRecord> | null {
    const snap = this.snapshot();
    if (snap.validity.state !== "valid" && snap.validity.state !== "reassigned") return null;
    const binding = this.currentBinding()!;
    const out = new Map<number, DecodedRecord>();
    for (const [slot, id] of binding.records.entries()) {
      if (!id) continue;
      const r = this.records.find(r => r.id === id && slotOf(r.kind, r.subject) === slot);
      if (r?.decoded) out.set(slot, r.decoded);
    }
    const { records, serials } = this.deferred;
    if (ROLES.some((role, i) => serials[role] && serials[role] !== binding.serials[i])) return out;
    for (const [slot, r] of records) if (r.kind !== "mirror") out.set(slot, decodeRecord(encodeRecord(r)));
    return out;
  }

  /** The serials sent with the last plain BIND, by role. */
  openSerials(): Record<CameraRole, number> | null {
    return this.bindState ? { ...this.bindState.serials } : null;
  }

  /** The serials the valid calibration is bound to, by role. */
  boundSerials(): Record<CameraRole, number> | null {
    const binding = this.currentBinding();
    return binding ? { L: binding.serials[0], R: binding.serials[1], C: binding.serials[2] } : null;
  }
}

function checkSaveable(records: RecordInput[]): void {
  if (records.some(r => r.kind === "binding")) throw new Error("The binding follows the saved records");
  for (const r of records) if (slotOf(r.kind, r.subject) < 0) throw new Error(`No binding slot for ${r.kind} ${r.subject}`);
}

function bySlot(records: RecordInput[]): Map<number, RecordInput> {
  return new Map(records.map(r => [slotOf(r.kind, r.subject), r]));
}

function bindState(serials: Record<CameraRole, number>, reply: BindReply): BindState {
  return { serials, results: reply.results, reassigned: reply.reassigned, revision: reply.revision };
}


let active: ControllerStore | null = null;
export const activeControllerStore = (): ControllerStore | null => active;
export const setActiveControllerStore = (store: ControllerStore | null): void => {
  active = store;
};

/** What waits once `records` do too: each replaces the one that waits for its slot. */
export function withWaiting(left: PendingWrites | null, records: RecordInput[]): PendingWrites {
  const before = (left?.records ?? []).map(recordFromText).filter(r => r !== null), serials = { ...left?.serials };
  for (const r of records) if (r.subject !== "rig" && r.cameraSerial) serials[r.subject] = r.cameraSerial;
  return { records: [...new Map([...bySlot(before), ...bySlot(records)]).values()].map(recordToText), serials };
}
