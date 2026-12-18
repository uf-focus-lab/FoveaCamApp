// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Calibration records for the controller store (lib/Protocol/Calibration.h):
// Mirror and Binding records, sealed with their CRC, and the STORE WRITE and
// COMMIT sequence that stores one.

import { crc32 } from "node:zlib";
import type { Device } from "core/Controller";
import type { Bounded, MirrorRecord } from "core/Motion";

const KIND = { mirror: 1, binding: 5 };
const SUBJECT = { L: 0, R: 1, rig: 3 };
const HEADER_BYTES = 30;
const WRITE_CHUNK = 224;

function sealed(kind: number, subject: number, id: Buffer, cameraSerial: number, payload: Buffer) {
  const header = Buffer.alloc(HEADER_BYTES);
  header.writeUInt16LE(kind, 0);
  header[2] = 1;
  header[3] = subject;
  header.writeUInt16LE(payload.length, 4);
  id.copy(header, 6);
  header.writeUInt32LE(cameraSerial >>> 0, 22);
  header.writeUInt32LE(crc32(payload, crc32(header.subarray(0, 26))) >>> 0, 26);
  return Buffer.concat([header, payload]);
}

/** A 16-byte record ID from a short tag. */
export function recordId(tag: string) {
  const id = Buffer.alloc(16);
  id.write(tag, "latin1");
  return id;
}

function bounded(b: Bounded): [number, number, number] {
  return typeof b === "number" ? [b, b, b] : [b.value, b.min ?? b.value, b.max ?? b.value];
}

export function mirrorRecordBytes(m: MirrorRecord, eye: "L" | "R", cameraSerial: number, id: Buffer) {
  const p = Buffer.alloc(124);
  let o = 0;
  const float = (v: number) => {
    p.writeFloatLE(v, o);
    o += 4;
  };
  for (const a of [m.x, m.y]) {
    for (const b of [a.resonanceHz, a.q, a.gainRadPerVolt, a.delayUs]) bounded(b).forEach(float);
    float(a.tiltLimitRad);
  }
  p[o] = m.filter.model === "bessel5" ? 1 : 0;
  p.writeUInt16LE(m.filter.measuredHz, o + 2);
  p.writeUInt16LE(m.filter.profileHz[0], o + 4);
  p.writeUInt16LE(m.filter.profileHz[1], o + 6);
  p.writeFloatLE(m.filter.cornerPerSetting ?? 0, o + 8);
  o += 12;
  float(m.voltageLimit);
  float(m.slewVoltsPerMs);
  return sealed(KIND.mirror, SUBJECT[eye], id, cameraSerial, p);
}

/** A Binding naming the L and R Mirror records for camera serials L, R, C. */
export function bindingRecordBytes(serials: [number, number, number], mirrors: { L: Buffer; R: Buffer }, id: Buffer) {
  const p = Buffer.alloc(148);
  serials.forEach((s, i) => p.writeUInt32LE(s, i * 4));
  mirrors.L.copy(p, 20);
  mirrors.R.copy(p, 36);
  return sealed(KIND.binding, SUBJECT.rig, id, 0, p);
}

/** Stages `bytes` with STORE WRITE and stores them with COMMIT. */
export async function commitRecord(device: InstanceType<typeof Device>, bytes: Buffer) {
  for (let offset = 0; offset < bytes.length; offset += WRITE_CHUNK) {
    const chunk = bytes.subarray(offset, Math.min(bytes.length, offset + WRITE_CHUNK));
    const body = Buffer.alloc(3 + chunk.length);
    body.writeUInt16LE(offset, 0);
    body[2] = chunk.length;
    chunk.copy(body, 3);
    await device.store("write", body);
  }
  const length = Buffer.alloc(2);
  length.writeUInt16LE(bytes.length, 0);
  return device.store("commit", length);
}
