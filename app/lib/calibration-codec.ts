// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Controller calibration records (lib/Protocol/Calibration.h), encoded and
// decoded from one table of struct layouts. Packed little-endian.
// spec: docs/spec/orchestration/calibration-store.md#records

type Scalar = "u8" | "u16" | "u32" | "f32";
export type Field = readonly [name: string, type: Scalar | Layout, count?: number | readonly number[]];
export type Layout = readonly Field[];

const SCALAR_BYTES: Record<Scalar, number> = { u8: 1, u16: 2, u32: 4, f32: 4 };

const counts = (count: Field[2]): number[] =>
  count === undefined ? [] : typeof count === "number" ? [count] : [...count];

function typeBytes(type: Scalar | Layout): number {
  return typeof type === "string" ? SCALAR_BYTES[type] : layoutBytes(type);
}

function fieldBytes([, type, count]: Field): number {
  return counts(count).reduce((n, c) => n * c, typeBytes(type));
}

export function layoutBytes(layout: Layout): number {
  return layout.reduce((n, field) => n + fieldBytes(field), 0);
}

/** Byte offset of a dotted field path (`x.q`, `filter.profile_hz`). */
export function offsetOf(layout: Layout, path: string): number {
  const [head, ...rest] = path.split(".");
  let offset = 0;
  for (const field of layout) {
    if (field[0] === head) {
      if (!rest.length) return offset;
      if (typeof field[1] === "string") break;
      return offset + offsetOf(field[1], rest.join("."));
    }
    offset += fieldBytes(field);
  }
  throw new Error(`No field ${path}`);
}

type Value = number | Value[] | { [name: string]: Value };

function readType(view: DataView, at: number, type: Scalar | Layout): Value {
  switch (type) {
    case "u8": return view.getUint8(at);
    case "u16": return view.getUint16(at, true);
    case "u32": return view.getUint32(at, true);
    case "f32": return view.getFloat32(at, true);
    default: return readLayout(view, at, type);
  }
}

function readArray(view: DataView, at: number, type: Scalar | Layout, dims: number[]): Value {
  if (!dims.length) return readType(view, at, type);
  const [n, ...inner] = dims;
  const stride = inner.reduce((s, c) => s * c, typeBytes(type));
  return Array.from({ length: n! }, (_, i) => readArray(view, at + i * stride, type, inner));
}

function readLayout(view: DataView, at: number, layout: Layout): { [name: string]: Value } {
  const out: { [name: string]: Value } = {};
  for (const field of layout) {
    out[field[0]] = readArray(view, at, field[1], counts(field[2]));
    at += fieldBytes(field);
  }
  return out;
}

function writeType(view: DataView, at: number, type: Scalar | Layout, value: Value): void {
  switch (type) {
    case "u8": return view.setUint8(at, value as number);
    case "u16": return view.setUint16(at, value as number, true);
    case "u32": return view.setUint32(at, value as number, true);
    case "f32": return view.setFloat32(at, value as number, true);
    default: return writeLayout(view, at, type, value as { [name: string]: Value });
  }
}

function writeArray(view: DataView, at: number, type: Scalar | Layout, dims: number[], value: Value): void {
  if (!dims.length) return writeType(view, at, type, value);
  const [n, ...inner] = dims;
  const stride = inner.reduce((s, c) => s * c, typeBytes(type));
  const items = value as Value[];
  if (!Array.isArray(items) || items.length !== n) throw new RangeError(`Expected ${n} values`);
  items.forEach((item, i) => writeArray(view, at + i * stride, type, inner, item));
}

function writeLayout(view: DataView, at: number, layout: Layout, value: { [name: string]: Value }): void {
  for (const field of layout) {
    const v = value[field[0]];
    if (v === undefined) throw new RangeError(`Missing field ${field[0]}`);
    writeArray(view, at, field[1], counts(field[2]), v);
    at += fieldBytes(field);
  }
}

export function decodeLayout<T>(layout: Layout, bytes: Uint8Array): T {
  if (bytes.byteLength < layoutBytes(layout)) throw new RangeError("Record too short");
  return readLayout(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), 0, layout) as T;
}

export function encodeLayout<T>(layout: Layout, value: T): Uint8Array {
  const bytes = new Uint8Array(layoutBytes(layout));
  writeLayout(new DataView(bytes.buffer), 0, layout, value as { [name: string]: Value });
  return bytes;
}

// ---- Calibration.h ----------------------------------------------------------

export const ID_BYTES = 16;
export const ROLES = ["L", "R", "C"] as const;
export type CameraRole = (typeof ROLES)[number];
export type Subject = CameraRole | "rig";
export const SUBJECTS: readonly Subject[] = ["L", "R", "C", "rig"];
export type RecordKind = "mirror" | "steering" | "camera" | "rig" | "binding";
export const KINDS: Readonly<Record<RecordKind, number>> = { mirror: 1, steering: 2, camera: 3, rig: 4, binding: 5 };

export const HEADER: Layout = [
  ["kind", "u16"],
  ["schema", "u8"],
  ["subject", "u8"],
  ["length", "u16"],
  ["id", "u8", ID_BYTES],
  ["camera_serial", "u32"],
  ["crc32", "u32"],
];

const BOUNDED: Layout = [["value", "f32"], ["min", "f32"], ["max", "f32"]];
const MIRROR_AXIS: Layout = [
  ["resonance_hz", BOUNDED],
  ["q", BOUNDED],
  ["gain_rad_per_volt", BOUNDED],
  ["delay_us", BOUNDED],
  ["tilt_limit_rad", "f32"],
];
const MIRROR_FILTER: Layout = [
  ["model", "u8"],
  ["headroom_volts", "u8"],
  ["measured_hz", "u16"],
  ["profile_hz", "u16", 2],
  ["corner_per_setting", "f32"],
];
const CUBIC: Layout = [["x", "f32", 10], ["y", "f32", 10]];

export const SLOTS = [
  ["mirror", "L"],
  ["mirror", "R"],
  ["steering", "L"],
  ["steering", "R"],
  ["camera", "L"],
  ["camera", "R"],
  ["camera", "C"],
  ["rig", "rig"],
] as const satisfies readonly (readonly [RecordKind, Subject])[];

export const PAYLOADS = {
  mirror: [
    ["x", MIRROR_AXIS],
    ["y", MIRROR_AXIS],
    ["filter", MIRROR_FILTER],
    ["voltage_limit", "f32"],
    ["slew_volts_per_ms", "f32"],
  ],
  steering: [
    ["angle_to_volts", CUBIC],
    ["volts_to_angle", CUBIC],
    ["drift_x", "f32"],
    ["drift_y", "f32"],
    ["magnification", "f32"],
    ["angle_to_homography", [["h", "f32", [9, 6]]]],
  ],
  camera: [
    ["width", "f32"],
    ["height", "f32"],
    ["fx", "f32"],
    ["fy", "f32"],
    ["cx", "f32"],
    ["cy", "f32"],
    ["distortion", "f32", 5],
  ],
  rig: [
    ["baseline_mm", "f32"],
    ["zoom_override", "f32"],
    ["settle_us", "f32"],
    ["reserved", "f32"],
    ["trigger_delay_us", "f32"],
    ["response_delay_us", "f32"],
    ["ring_lead_us", "f32"],
  ],
  binding: [
    ["serials", "u32", 3],
    ["revision", "u32"],
    ["reassigned", "u8"],
    ["reserved", "u8", 3],
    ["records", "u8", [SLOTS.length, ID_BYTES]],
  ],
} as const satisfies Record<RecordKind, Layout>;

/** The schema this host reads and writes, per kind. */
export const SCHEMAS: Readonly<Record<RecordKind, number>> = { mirror: 1, steering: 1, camera: 1, rig: 1, binding: 1 };

export const HEADER_BYTES = layoutBytes(HEADER);
export const CRC_OFFSET = offsetOf(HEADER, "crc32");

export type Bounded = { value: number; min: number; max: number };
export type MirrorAxisPayload = {
  resonance_hz: Bounded;
  q: Bounded;
  gain_rad_per_volt: Bounded;
  delay_us: Bounded;
  tilt_limit_rad: number;
};
export type MirrorPayload = {
  x: MirrorAxisPayload;
  y: MirrorAxisPayload;
  filter: { model: number; headroom_volts: number; measured_hz: number; profile_hz: [number, number]; corner_per_setting: number };
  voltage_limit: number;
  slew_volts_per_ms: number;
};
export type SteeringPayload = {
  angle_to_volts: { x: number[]; y: number[] };
  volts_to_angle: { x: number[]; y: number[] };
  drift_x: number;
  drift_y: number;
  magnification: number;
  angle_to_homography: { h: number[][] };
};
export type CameraPayload = {
  width: number;
  height: number;
  fx: number;
  fy: number;
  cx: number;
  cy: number;
  distortion: number[];
};
export type RigPayload = {
  baseline_mm: number;
  zoom_override: number;
  settle_us: number;
  /** Unused; written 0. */
  reserved: number;
  trigger_delay_us: number;
  response_delay_us: number;
  ring_lead_us: number;
};
/** Serials by role L, R, C; `reassigned` bit per role; record IDs by slot
 *  (`SLOTS` order), `null` for an empty slot. */
export type BindingPayload = {
  serials: [number, number, number];
  revision: number;
  reassigned: number;
  records: (string | null)[];
};

export type PayloadOf = {
  mirror: MirrorPayload;
  steering: SteeringPayload;
  camera: CameraPayload;
  rig: RigPayload;
  binding: BindingPayload;
};

export type RecordHeader = {
  kind: RecordKind | number;
  schema: number;
  subject: Subject | number;
  length: number;
  id: string;
  cameraSerial: number;
  crc32: number;
};

export type RecordStatus = "ok" | "badCrc" | "unknownSchema" | "badLength";

export type DecodedRecord = {
  header: RecordHeader;
  status: RecordStatus;
  /** Present when the status is ok. */
  payload: PayloadOf[RecordKind] | null;
};

export type RecordInput<K extends RecordKind = RecordKind> = {
  kind: K;
  subject: Subject;
  id: string;
  cameraSerial: number;
  payload: PayloadOf[K];
};

const kindName = (kind: number): RecordKind | number =>
  (Object.keys(KINDS) as RecordKind[]).find(k => KINDS[k] === kind) ?? kind;
const subjectName = (subject: number): Subject | number => SUBJECTS[subject] ?? subject;

// CRC-32/ISO-HDLC (zlib).
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32Update(state: number, bytes: Uint8Array): number {
  for (const b of bytes) state = CRC_TABLE[(state ^ b) & 0xff]! ^ (state >>> 8);
  return state >>> 0;
}

export function crc32(bytes: Uint8Array): number {
  return (crc32Update(0xffffffff, bytes) ^ 0xffffffff) >>> 0;
}

/** CRC over the header up to `crc32`, then the payload. */
export function recordChecksum(record: Uint8Array): number {
  const state = crc32Update(0xffffffff, record.subarray(0, CRC_OFFSET));
  return (crc32Update(state, record.subarray(HEADER_BYTES)) ^ 0xffffffff) >>> 0;
}

export function idBytes(id: string): number[] {
  if (!/^[0-9a-f]{32}$/.test(id)) throw new RangeError(`Record ID must be 32 lowercase hex digits (got ${id})`);
  return Array.from({ length: ID_BYTES }, (_, i) => parseInt(id.slice(2 * i, 2 * i + 2), 16));
}

export function idHex(bytes: readonly number[]): string {
  return bytes.map(b => b.toString(16).padStart(2, "0")).join("");
}

const EMPTY_ID = "0".repeat(32);

function encodePayload(kind: RecordKind, payload: PayloadOf[RecordKind]): Uint8Array {
  if (kind !== "binding") return encodeLayout(PAYLOADS[kind], payload);
  const b = payload as BindingPayload;
  if (b.records.length !== SLOTS.length) throw new RangeError(`A binding names ${SLOTS.length} slots`);
  return encodeLayout(PAYLOADS.binding, {
    serials: b.serials,
    revision: b.revision,
    reassigned: b.reassigned,
    reserved: [0, 0, 0],
    records: b.records.map(id => idBytes(id ?? EMPTY_ID)),
  });
}

function decodePayload(kind: RecordKind, bytes: Uint8Array): PayloadOf[RecordKind] {
  const raw = decodeLayout<Record<string, unknown>>(PAYLOADS[kind], bytes);
  if (kind !== "binding") return raw as unknown as PayloadOf[RecordKind];
  const ids = (raw.records as number[][]).map(idHex);
  return {
    serials: raw.serials as [number, number, number],
    revision: raw.revision as number,
    reassigned: raw.reassigned as number,
    records: ids.map(id => (id === EMPTY_ID ? null : id)),
  };
}

/** Header and payload with the CRC filled in. */
export function encodeRecord(input: RecordInput): Uint8Array {
  const payload = encodePayload(input.kind, input.payload);
  const header = encodeLayout(HEADER, {
    kind: KINDS[input.kind],
    schema: SCHEMAS[input.kind],
    subject: SUBJECTS.indexOf(input.subject),
    length: payload.byteLength,
    id: idBytes(input.id),
    camera_serial: input.cameraSerial >>> 0,
    crc32: 0,
  });
  const record = new Uint8Array(HEADER_BYTES + payload.byteLength);
  record.set(header);
  record.set(payload, HEADER_BYTES);
  new DataView(record.buffer).setUint32(CRC_OFFSET, recordChecksum(record), true);
  return record;
}

export function decodeHeader(bytes: Uint8Array): RecordHeader {
  const raw = decodeLayout<{ kind: number; schema: number; subject: number; length: number; id: number[]; camera_serial: number; crc32: number }>(HEADER, bytes);
  return {
    kind: kindName(raw.kind),
    schema: raw.schema,
    subject: subjectName(raw.subject),
    length: raw.length,
    id: idHex(raw.id),
    cameraSerial: raw.camera_serial,
    crc32: raw.crc32,
  };
}

/** The schema a host accepts: a known kind at this host's schema. */
export function acceptedSchema(header: Pick<RecordHeader, "kind" | "schema">): header is { kind: RecordKind; schema: number } {
  return typeof header.kind === "string" && SCHEMAS[header.kind] === header.schema;
}

export function decodeRecord(bytes: Uint8Array): DecodedRecord {
  const header = decodeHeader(bytes);
  const body = bytes.subarray(HEADER_BYTES);
  if (body.byteLength !== header.length) return { header, status: "badLength", payload: null };
  if (recordChecksum(bytes) !== header.crc32) return { header, status: "badCrc", payload: null };
  if (!acceptedSchema(header)) return { header, status: "unknownSchema", payload: null };
  if (header.length !== layoutBytes(PAYLOADS[header.kind])) return { header, status: "badLength", payload: null };
  return { header, status: "ok", payload: decodePayload(header.kind, body) };
}

/** The binding slot of a kind and subject, or -1. */
export function slotOf(kind: RecordKind | number, subject: Subject | number): number {
  return SLOTS.findIndex(([k, s]) => k === kind && s === subject);
}

/** The role a slot depends on: its subject. */
export function slotName(slot: number): string {
  const [kind, subject] = SLOTS[slot]!;
  const name = kind[0]!.toUpperCase() + kind.slice(1);
  return subject === "rig" ? name : `${name} ${subject}`;
}
