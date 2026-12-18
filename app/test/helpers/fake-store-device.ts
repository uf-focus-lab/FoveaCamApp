// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// A controller store and BIND as docs/spec/controller/serial-protocol.md
// describes them, in memory, on a fake clock: paged LIST, chunked READ,
// staged WRITE, COMMIT that replaces by kind and subject and re-stamps the
// binding, FORMAT, BIND with reassignment, and the 100 ms throttles.

import {
  HEADER_BYTES,
  crc32,
  decodeRecord,
  encodeRecord,
  type BindingPayload,
  type RecordInput,
} from "@lib/calibration-codec";

type Err = Error & { status?: string };
const fail = (status: string, message = status): never => {
  throw Object.assign(new Error(message), { status }) as Err;
};

const u16 = (b: Uint8Array, at: number) => b[at]! | (b[at + 1]! << 8);
const u32 = (b: Uint8Array, at: number) => (b[at]! | (b[at + 1]! << 8) | (b[at + 2]! << 16) | (b[at + 3]! << 24)) >>> 0;

export function fakeClock() {
  let t = 0;
  return {
    now: () => t,
    sleep: async (ms: number) => {
      t += ms;
    },
    advance(ms: number) {
      t += ms;
    },
  };
}

export function makeStoreDevice(clock = fakeClock()) {
  const records: Uint8Array[] = [];
  let staged = new Uint8Array(512);
  let revision = 1;
  let lastCommit = -Infinity;
  let lastBind = -Infinity;
  const commits: number[] = [];
  const binds: Array<{ serials: number[]; reassign?: boolean; role?: string }> = [];
  const flags = { safeMode: false, storeIgnored: false, enabled: false };
  /** Status the manifest reports per record index, over the computed one. */
  const statusOverride = new Map<string, "badCrc" | "unknownSchema">();

  const digest = () => crc32(Uint8Array.from(records.flatMap(r => [...r.subarray(0, HEADER_BYTES)])));
  const findBinding = () => records.findIndex(r => decodeRecord(r).header.kind === "binding");
  const throttle = (last: number) => {
    if (clock.now() - last < 100) fail("Throttled");
  };

  function entry(record: Uint8Array) {
    const d = decodeRecord(record);
    return {
      kind: d.header.kind,
      schema: d.header.schema,
      subject: d.header.subject,
      length: d.header.length,
      id: d.header.id,
      cameraSerial: d.header.cameraSerial,
      crc32: d.header.crc32,
      status: statusOverride.get(d.header.id) ?? d.status,
    };
  }

  function put(record: Uint8Array): void {
    const d = decodeRecord(record);
    const at = records.findIndex(r => {
      const h = decodeRecord(r).header;
      return h.kind === d.header.kind && h.subject === d.header.subject;
    });
    if (at >= 0) records[at] = record;
    else records.push(record);
    revision++;
  }

  function rewriteBinding(update: (b: BindingPayload) => void): void {
    const at = findBinding();
    const d = decodeRecord(records[at]!);
    const payload = d.payload as BindingPayload;
    update(payload);
    records[at] = encodeRecord({ ...d.header, payload } as RecordInput);
  }

  const device = {
    state: async () => ({
      safeMode: flags.safeMode,
      storeIgnored: flags.storeIgnored,
      storeRevision: flags.storeIgnored ? 0 : revision,
      manifestDigest: flags.storeIgnored ? 0 : digest(),
    }),
    store: async (op: string, body: Uint8Array = new Uint8Array()) => {
      const visible = flags.storeIgnored ? [] : records;
      switch (op) {
        case "list": {
          const first = body[0]!;
          return { op, revision, digest: digest(), total: visible.length, first, entries: visible.slice(first, first + 7).map(entry) };
        }
        case "read": {
          if (u32(body, 0) !== revision) fail("Stale");
          const record = visible[body[4]!] ?? fail("Range");
          const offset = u16(body, 5);
          const bytes = record.slice(offset, offset + 224);
          return { op, revision, index: body[4]!, offset, total: record.byteLength, bytes: bytes.buffer };
        }
        case "write": {
          if (flags.safeMode) fail("SafeMode");
          const offset = u16(body, 0);
          staged.set(body.subarray(3, 3 + body[2]!), offset);
          return { op, offset, count: body[2]! };
        }
        case "commit": {
          if (flags.safeMode) fail("SafeMode");
          if (flags.enabled) fail("Busy");
          throttle(lastCommit);
          lastCommit = clock.now();
          commits.push(clock.now());
          const record = staged.slice(0, u16(body, 0));
          const d = decodeRecord(record);
          if (d.status !== "ok") fail("Storage");
          if (d.header.kind === "binding") {
            const previous = findBinding();
            const payload = d.payload as BindingPayload;
            payload.revision = previous >= 0 ? (decodeRecord(records[previous]!).payload as BindingPayload).revision + 1 : 1;
            payload.reassigned = 0;
            put(encodeRecord({ ...d.header, payload } as RecordInput));
          } else put(record);
          staged = new Uint8Array(512);
          return { op, revision, digest: digest() };
        }
        case "format": {
          if (flags.enabled) fail("Busy");
          throttle(lastCommit);
          lastCommit = clock.now();
          records.length = 0;
          revision++;
          return { op, revision, digest: digest() };
        }
        default:
          return fail("Unknown");
      }
    },
    bind: async (request: { serials: [number, number, number]; reassign?: boolean; role?: "L" | "R" | "C" }) => {
      throttle(lastBind);
      lastBind = clock.now();
      binds.push({ serials: [...request.serials], ...(request.reassign ? { reassign: true, role: request.role } : {}) });
      const at = flags.storeIgnored ? -1 : findBinding();
      if (request.reassign) {
        if (flags.enabled) fail("Busy");
        if (at < 0) fail("Unknown");
        const role = ["L", "R", "C"].indexOf(request.role!);
        rewriteBinding(b => {
          b.serials[role] = request.serials[role]!;
          b.revision++;
          b.reassigned |= 1 << role;
        });
        revision++;
      }
      if (at < 0) return { results: ["absent", "absent", "absent"], reassigned: 0, revision: 0 };
      const b = decodeRecord(records[at]!).payload as BindingPayload;
      return {
        results: request.serials.map((s, i) => (!b.serials[i] ? "absent" : b.serials[i] === s ? "match" : "mismatch")),
        reassigned: b.reassigned,
        revision: b.revision,
      };
    },
  };

  return {
    device,
    clock,
    records,
    commits,
    binds,
    flags,
    statusOverride,
    /** Puts a record as if committed earlier, bypassing the checks. */
    seed(record: Uint8Array) {
      put(record);
    },
    get revision() {
      return revision;
    },
  };
}

export type StoreDevice = ReturnType<typeof makeStoreDevice>;
