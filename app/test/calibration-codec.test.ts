// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The TS calibration record codec against lib/Protocol/Calibration.h: sizes
// and offsets, and byte-exact round trips of records sealed by the C++
// structs (fixtures/calibration-records.cpp).

import { describe, expect, it } from "vitest";
import fixture from "./fixtures/calibration-records.json";
import {
  HEADER,
  HEADER_BYTES,
  PAYLOADS,
  crc32,
  decodeRecord,
  encodeRecord,
  layoutBytes,
  offsetOf,
  slotName,
  slotOf,
  type BindingPayload,
  type CameraPayload,
  type MirrorPayload,
  type RecordInput,
  type RecordKind,
  type SteeringPayload,
} from "@lib/calibration-codec";

const bytes = (hex: string) => Uint8Array.from(hex.match(/../g)!.map(h => parseInt(h, 16)));
const hex = (b: Uint8Array) => Array.from(b, x => x.toString(16).padStart(2, "0")).join("");
const records = fixture.records as Record<string, string>;

describe("calibration record layout", () => {
  it("matches the header's sizes and offsets", () => {
    expect(fixture.sizes).toEqual({ Header: 30, Mirror: 124, Steering: 388, Camera: 44, Rig: 28, Binding: 148 });
    expect(HEADER_BYTES).toBe(fixture.sizes.Header);
    const kinds: Record<string, RecordKind> = { Mirror: "mirror", Steering: "steering", Camera: "camera", Rig: "rig", Binding: "binding" };
    for (const [name, kind] of Object.entries(kinds))
      expect(layoutBytes(PAYLOADS[kind]), name).toBe(fixture.sizes[name as keyof typeof fixture.sizes]);
    const o = fixture.offsets;
    expect(offsetOf(HEADER, "crc32")).toBe(o["Header.crc32"]);
    expect(offsetOf(HEADER, "camera_serial")).toBe(o["Header.camera_serial"]);
    expect(offsetOf(PAYLOADS.mirror, "filter")).toBe(o["Mirror.filter"]);
    expect(offsetOf(PAYLOADS.mirror, "voltage_limit")).toBe(o["Mirror.voltage_limit"]);
    expect(offsetOf(PAYLOADS.steering, "drift_x")).toBe(o["Steering.drift_x"]);
    expect(offsetOf(PAYLOADS.steering, "angle_to_homography")).toBe(o["Steering.angle_to_homography"]);
    expect(offsetOf(PAYLOADS.binding, "revision")).toBe(o["Binding.revision"]);
    expect(offsetOf(PAYLOADS.binding, "records")).toBe(o["Binding.records"]);
    expect(offsetOf(PAYLOADS.rig, "ring_lead_us")).toBe(o["Rig.ring_lead_us"]);
  });

  it("uses the zlib CRC-32", () => {
    expect(crc32(new TextEncoder().encode("123456789"))).toBe(fixture.crc32Check);
  });

  it("orders binding slots as the header does", () => {
    expect(slotOf("mirror", "L")).toBe(0);
    expect(slotOf("camera", "C")).toBe(6);
    expect(slotOf("rig", "rig")).toBe(7);
    expect(slotOf("binding", "rig")).toBe(-1);
    expect(slotName(3)).toBe("Steering R");
    expect(slotName(7)).toBe("Rig");
  });
});

describe("calibration record round trips", () => {
  it("decodes every C++ record and encodes it back byte for byte", () => {
    for (const [name, h] of Object.entries(records)) {
      const decoded = decodeRecord(bytes(h));
      expect(decoded.status, name).toBe("ok");
      const { kind, subject, id, cameraSerial } = decoded.header;
      const input = { kind, subject, id, cameraSerial, payload: decoded.payload } as RecordInput;
      expect(hex(encodeRecord(input)), name).toBe(h);
    }
  });

  it("reads the C++ values", () => {
    const mirror = decodeRecord(bytes(records.mirrorL!));
    expect(mirror.header).toMatchObject({ kind: "mirror", schema: 1, subject: "L", length: 124, id: "101112131415161718191a1b1c1d1e1f" });
    const m = mirror.payload as MirrorPayload;
    expect(m.x.resonance_hz).toEqual({ value: 900, min: 450, max: 1350 });
    expect(m.filter).toMatchObject({ model: 1, measured_hz: 120, profile_hz: [120, 0] });
    expect(m.filter.corner_per_setting).toBeCloseTo(0.6, 6);
    expect(m.voltage_limit).toBe(85);

    const steering = decodeRecord(bytes(records.steeringR!));
    expect(steering.header).toMatchObject({ subject: "R", cameraSerial: 24155467 });
    const s = steering.payload as SteeringPayload;
    expect(s.angle_to_volts.x[3]).toBeCloseTo(0.5, 6);
    expect(s.magnification).toBe(6.5);
    expect(s.angle_to_homography.h[8]![5]).toBeCloseTo(8.5, 5);

    const camera = decodeRecord(bytes(records.cameraC!)).payload as CameraPayload;
    expect(camera).toMatchObject({ width: 1440, height: 1080, cx: 720, cy: 540 });

    const binding = decodeRecord(bytes(records.binding!)).payload as BindingPayload;
    expect(binding.serials).toEqual([24044020, 24155467, 22011234]);
    expect(binding.revision).toBe(7);
    expect(binding.reassigned).toBe(2);
    expect(binding.records[4]).toBeNull();
    expect(binding.records[0]).toBe("808182838485868788898a8b8c8d8e8f");
  });

  it("flags a bad CRC, an unknown schema and a bad length", () => {
    const good = bytes(records.rig!);
    const flipped = good.slice();
    flipped[HEADER_BYTES + 3]! ^= 1;
    expect(decodeRecord(flipped).status).toBe("badCrc");
    const unknown = encodeRecord({ kind: "rig", subject: "rig", id: "ab".repeat(16), cameraSerial: 0, payload: decodeRecord(good).payload! } as RecordInput);
    unknown[2] = 9;
    const view = new DataView(unknown.buffer);
    view.setUint32(26, 0);
    expect(decodeRecord(unknown).status).toBe("badCrc");
    expect(decodeRecord(good.subarray(0, good.length - 1)).status).toBe("badLength");
  });

  it("recognises a record of a newer schema with a good CRC", async () => {
    const { recordChecksum } = await import("@lib/calibration-codec");
    const record = bytes(records.rig!).slice();
    record[2] = 2;
    new DataView(record.buffer).setUint32(26, recordChecksum(record), true);
    expect(decodeRecord(record).status).toBe("unknownSchema");
  });

  it("refuses malformed IDs and slot counts", () => {
    const rig = decodeRecord(bytes(records.rig!)).payload!;
    expect(() => encodeRecord({ kind: "rig", subject: "rig", id: "XYZ", cameraSerial: 0, payload: rig } as RecordInput)).toThrow(/32 lowercase hex/);
    const binding = { serials: [1, 2, 3], revision: 0, reassigned: 0, records: [null] } as BindingPayload;
    expect(() => encodeRecord({ kind: "binding", subject: "rig", id: "ab".repeat(16), cameraSerial: 0, payload: binding })).toThrow(/8 slots/);
  });
});
