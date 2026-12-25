// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Controller protocol 4.5.0 framing for tests that play the controller side
// of a pty: CRC-16 checksum, 5-byte header, COBS with a zero delimiter.

export const Method = { GET: 0x10, SET: 0x20, ACK: 0x30, REJ: 0x40, SYN: 0xf0 } as const;
export const Prop = {
  VERSION: 0x01,
  STATE: 0x02,
  ENABLE: 0x03,
  BIAS: 0x04,
  LOG_LEVEL: 0x05,
  SEGMENTS: 0x06,
  TRIGGERS: 0x07,
  HALT: 0x08,
  EXPOSURE: 0x09,
  FAULT: 0x0a,
  STORE: 0x0b,
  BIND: 0x0c,
  REPEAT: 0x0e,
  LOG: 0x0f,
} as const;

export interface Packet {
  method: number;
  prop: number;
  seq: number;
  payload: Buffer;
}

export function cobs(bytes: Uint8Array): Buffer {
  const out = [1];
  let block = 0;
  for (const byte of bytes) {
    if (byte === 0) {
      block = out.length;
      out.push(1);
    } else {
      out[block]++;
      out.push(byte);
    }
  }
  out.push(0);
  return Buffer.from(out);
}

export function uncobs(frame: Uint8Array): Buffer | null {
  const out: number[] = [];
  let i = 0;
  while (i < frame.length) {
    const code = frame[i++];
    if (code === 0) return null;
    for (let j = 1; j < code; j++) {
      if (i >= frame.length) return null;
      out.push(frame[i++]);
    }
    if (code < 0xff && i < frame.length) out.push(0);
  }
  return Buffer.from(out);
}

const CRC_TABLE = Array.from({ length: 256 }, (_, i) => {
  let c = i << 8;
  for (let bit = 0; bit < 8; bit++) c = c & 0x8000 ? ((c << 1) ^ 0x1021) & 0xffff : (c << 1) & 0xffff;
  return c;
});

/** CRC-16/CCITT-FALSE: polynomial 0x1021, initial 0xFFFF. */
export function crc16(bytes: Uint8Array): number {
  let crc = 0xffff;
  for (const byte of bytes) crc = ((crc << 8) & 0xffff) ^ CRC_TABLE[(crc >> 8) ^ byte];
  return crc;
}

export function frame(method: number, prop: number, seq: number, payload: Uint8Array = Buffer.alloc(0)): Buffer {
  const body = Buffer.concat([Buffer.from([method | prop, seq & 0xff, seq >> 8]), Buffer.from(payload)]);
  const crc = crc16(body);
  return cobs(Buffer.concat([Buffer.from([crc & 0xff, crc >> 8]), body]));
}

/** The framed packet with its CRC inverted: what a bit error on the wire leaves. */
export function corrupt(framed: Buffer): Buffer {
  const decoded = uncobs(framed.subarray(0, framed.length - 1))!;
  decoded[0] ^= 0xff;
  decoded[1] ^= 0xff;
  return cobs(decoded);
}

export function parse(decoded: Buffer): Packet | null {
  if (decoded.length < 5 || decoded.readUInt16LE(0) !== crc16(decoded.subarray(2))) return null;
  return {
    method: decoded[2] & 0xf0,
    prop: decoded[2] & 0x0f,
    seq: decoded.readUInt16LE(3),
    payload: decoded.subarray(5),
  };
}

/** Splits a byte stream into packets; returns the unconsumed tail. */
export function split(stream: Buffer): { packets: Packet[]; rest: Buffer } {
  const packets: Packet[] = [];
  let start = 0;
  for (let i = 0; i < stream.length; i++) {
    if (stream[i] !== 0) continue;
    const decoded = uncobs(stream.subarray(start, i));
    const packet = decoded && parse(decoded);
    if (packet) packets.push(packet);
    start = i + 1;
  }
  return { packets, rest: stream.subarray(start) };
}

export interface StateFields {
  enabled?: boolean;
  disarm?: number;
  bias?: number;
  now?: bigint;
  profile?: number;
  grant?: number;
  /** Per lane: playing, tail, free, flags, then the tail pose x, y (default 0). */
  lanes?: [number, number, number, number, number?, number?][];
  triggersFree?: number;
  counters?: [number, number, number, number];
  storeRevision?: number;
  manifestDigest?: number;
  /** Per lane, in 1/1000 of the envelope. */
  envelopePeak?: [number, number];
  /** Busy, then playback. */
  tickUs?: [number, number];
  triggerUs?: number;
  filterHz?: number;
  safeMode?: boolean;
  storeIgnored?: boolean;
  watchdogResets?: number;
}

export function state(s: StateFields): Buffer {
  const b = Buffer.alloc(91);
  b[0] = s.enabled ? 1 : 0;
  b[1] = s.disarm ?? 0;
  b[2] = s.safeMode ? 1 : 0;
  b[3] = s.storeIgnored ? 1 : 0;
  b[4] = s.watchdogResets ?? 0;
  b.writeUInt16LE(s.bias ?? 29490, 5);
  b.writeBigUInt64LE(s.now ?? 0n, 7);
  b[15] = s.profile ?? 0;
  b[16] = s.grant ?? 0;
  (s.lanes ?? [[0, 0, 4096, 0], [0, 0, 4096, 0]]).forEach(([playing, tail, free, flags, x = 0, y = 0], i) => {
    const o = 17 + i * 15;
    b.writeUInt32LE(playing, o);
    b.writeUInt32LE(tail, o + 4);
    b.writeUInt16LE(free, o + 8);
    b[o + 10] = flags;
    b.writeInt16LE(x, o + 11);
    b.writeInt16LE(y, o + 13);
  });
  b.writeUInt16LE(s.triggersFree ?? 256, 47);
  (s.counters ?? [0, 0, 0, 0]).forEach((v, i) => b.writeUInt32LE(v, 49 + i * 4));
  b.writeUInt32LE(s.storeRevision ?? 0, 65);
  b.writeUInt32LE(s.manifestDigest ?? 0, 69);
  (s.envelopePeak ?? [0, 0]).forEach((v, i) => b.writeUInt16LE(v, 73 + i * 2));
  (s.tickUs ?? [0, 0]).forEach((v, i) => b.writeUInt32LE(v, 77 + i * 4));
  b.writeUInt32LE(s.triggerUs ?? 0, 85);
  b.writeUInt16LE(s.filterHz ?? 120, 89);
  return b;
}
