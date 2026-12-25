// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The protocol 4.4.0 Device against a fake controller on a pty: handshake,
// decoded replies and pushes, the native link from a foreign thread, the
// lease keep-alive and its stall gate, and the disable on close.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  __linkSelfTest,
  type ControllerState,
  Device,
  type Exposure,
  type Fault,
  Protocol,
} from "core/Controller";
import { FakeController } from "./support/fake-controller.ts";
import { Method, Prop, frame, state } from "./support/wire.ts";
import { sleep, waitUntil, withTimeout } from "./support/sim.ts";

if (process.platform === "win32") {
  console.log("58-controller-device: skipped (requires openpty)");
  process.exit(0);
}

const limitsHeader = readFileSync(new URL("../../lib/Protocol/Limits.h", import.meta.url), "utf8");
const declared = [...limitsHeader.matchAll(/^constexpr \w+ (\w+) =/gm)].map((m) => m[1]);
assert.deepEqual(Object.keys(Protocol.Limits).sort(), declared.sort(), "every Limits.h constant is exported");
assert.equal(Protocol.Limits.LEASE_US, 3_000_000);
assert.equal(Protocol.Limits.NEUTRAL_BIAS, 29490);
assert.deepEqual({ ...Protocol.Version }, { major: 4, minor: 4, patch: 0 });
assert.equal(Protocol.Status.Overlap, 18);

{
  const old = await FakeController.start({ version: [3, 4, 0] });
  const device = new Device(old.path);
  await assert.rejects(device.verifyVersion(), /firmware 3\.4\.0 is incompatible\. Flash firmware 4\.4\.0\./);
  device.close();
  await old.stop();
}

const fake = await FakeController.start();
const device = new Device(fake.path);
try {
  assert.equal(device.connected, true);
  assert.deepEqual(await device.verifyVersion(), { major: 4, minor: 4, patch: 0 });

  const s = await device.state();
  assert.equal(s.enabled, false);
  assert.equal(s.disarm, "none");
  assert.equal(s.bias, 29490);
  assert.equal(typeof s.now, "bigint");
  assert.equal(s.profile, "baseline");
  assert.equal(s.grant, "notRequested");
  assert.deepEqual(s.lanes, [
    { playingSeq: 5, tailSeq: 9, free: 4092, x: 1200, y: -800, moving: true, braking: false },
    { playingSeq: 0, tailSeq: 0, free: 4096, x: -300, y: 450, moving: false, braking: true },
  ]);
  assert.equal(s.triggersFree, 250);
  assert.deepEqual(
    [s.maxLoopGapUs, s.tickJitterUs, s.maxLateWriteUs, s.txDropped],
    [120, 3, 7, 1],
  );
  assert.equal(s.storeRevision, 11);
  assert.equal(s.manifestDigest, 0xdeadbeef);
  assert.deepEqual(s.envelopePeak, [0, 1.25]);
  assert.deepEqual([s.maxTickBusyUs, s.maxTickPlaybackUs, s.maxTriggerBusyUs, s.filterHz], [31, 12, 2, 5000]);
  assert.deepEqual([s.safeMode, s.storeIgnored, s.watchdogResets], [false, false, 0]);

  assert.equal(await device.setLogLevel("INFO"), "INFO");
  assert.equal(await device.setBias(30000), 30000);
  assert.deepEqual(await device.bind({ serials: [101, 102, 103] }), {
    results: ["match", "mismatch", "absent"],
    reassigned: 4,
    revision: 7,
  });
  const list = await device.store("list", Uint8Array.of(0));
  assert.equal(list.op, "list");
  assert(list.op === "list");
  assert.equal(list.digest, 0xdeadbeef);
  assert.deepEqual(list.entries, [
    {
      kind: "mirror",
      schema: 1,
      subject: "R",
      length: 124,
      id: "a0a1a2a3a4a5a6a7a8a9aaabacadaeaf",
      cameraSerial: 0,
      crc32: 0x12345678,
      status: "ok",
    },
  ]);
  const body = Buffer.alloc(7);
  body.writeUInt32LE(11, 0);
  body[4] = 0;
  body.writeUInt16LE(0, 5);
  const read = await device.store("read", body);
  assert(read.op === "read");
  assert.deepEqual([...new Uint8Array(read.bytes)], [7, 8, 9]);
  assert.equal(read.total, 154);
  assert.deepEqual(await device.store("reload"), { op: "reload", revision: 12, digest: 0xfeedface });

  const enabled = await device.enable({ profile: "lifted" });
  assert.deepEqual(enabled, { enabled: true, profile: "baseline", grant: "unsupported" });
  await assert.rejects(device.setBias(31000), (e: Error & { code?: number; status?: string }) => {
    assert.equal(e.code, Protocol.Status.Busy);
    assert.equal(e.status, "Busy");
    assert.equal(e.message, "BIAS needs the drivers disabled");
    return true;
  });

  const native = await withTimeout(__linkSelfTest(device), 2000, "native link");
  assert.equal(native.halt.error, null);
  assert.deepEqual(native.halt.tailSeq, [9, 0]);
  assert.equal(native.halt.tailId, 3);
  assert.deepEqual(native.halt.pose, [
    [1500, -700],
    [-300, 450],
  ]);
  assert.equal(native.segments.error, null);
  assert.deepEqual([native.segments.lane, native.segments.tailSeq, native.segments.free], [1, 9, 4094]);
  assert.deepEqual([native.segments.x, native.segments.y], [-5, -6]);
  assert.equal(native.triggers.error, null);
  assert.deepEqual([native.triggers.tailId, native.triggers.free], [4, 255]);
  const wire = (await fake.query()).received;
  const segments = wire.find((r) => r.prop === Prop.SEGMENTS)!;
  const seg = Buffer.from(segments.payload);
  assert.equal(seg.length, 14 + 2 * 14);
  assert.deepEqual([seg[0], seg[1], seg.readUInt32LE(2), seg.readBigUInt64LE(6)], [1, 2, 7, 1_000_000n]);
  assert.deepEqual([seg.readUInt16LE(14), seg.readInt16LE(16), seg.readInt16LE(40)], [500, 1, -6]);
  const trig = Buffer.from(wire.find((r) => r.prop === Prop.TRIGGERS)!.payload);
  assert.deepEqual([trig[0], trig.readUInt32LE(1), trig.readBigUInt64LE(5), trig.readUInt32LE(13), trig[17]], [1, 3, 2_000_000n, 1500, 6]);
  assert.equal(wire.find((r) => r.prop === Prop.HALT)!.payload.length, 0);

  // Pushes.
  const exposures: Exposure[] = [];
  const faults: Fault[] = [];
  const logs: string[] = [];
  const states: ControllerState[] = [];
  device.onExposure((x) => exposures.push(x));
  device.onFault((f) => faults.push(f));
  device.onLog((text) => logs.push(text));
  device.onState((st) => states.push(st));
  const exposure = Buffer.alloc(93);
  exposure.writeUInt32LE(41, 0);
  exposure.writeUInt32LE(17, 4);
  exposure[8] = 6;
  exposure[9] = 8;
  exposure.writeBigUInt64LE(5_000_000n, 10);
  exposure.writeBigUInt64LE(5_002_500n, 18);
  exposure.writeBigUInt64LE(5_000_400n, 26);
  exposure.writeBigUInt64LE(5_002_000n, 34);
  exposure.writeUInt32LE(12, 42);
  exposure.writeUInt32LE(13, 46);
  [100, -200, 300, -400].forEach((v, i) => exposure.writeInt16LE(v, 50 + i * 2));
  exposure.writeUInt32LE(77, 58 + 16);
  exposure.writeUInt16LE(9, 90);
  const fault = Buffer.alloc(20);
  fault[0] = 1;
  fault[1] = 1;
  fault.writeUInt16LE(3, 2);
  fault.writeBigUInt64LE(6_000_000n, 4);
  fault.writeUInt32LE(55, 12);
  fault.writeInt32LE(-1310, 16);
  const logDropped = Buffer.alloc(20);
  logDropped[0] = 8;
  logDropped[1] = 0xff;
  logDropped.writeUInt16LE(40, 2);
  fake.write(
    Buffer.concat([
      frame(Method.SYN, Prop.EXPOSURE, 0, exposure),
      frame(Method.SYN, Prop.FAULT, 0, fault),
      frame(Method.SYN, Prop.FAULT, 0, logDropped),
      frame(Method.SYN, Prop.LOG, 0, Buffer.from("hello from the fake")),
      frame(Method.SYN, Prop.STATE, 0, state({ enabled: true, disarm: 0, now: 7n })),
    ]),
  );
  await waitUntil(() => states.length === 1, 2000, "pushes");
  assert.deepEqual(exposures, [
    {
      id: 41,
      frameId: 17,
      cameras: ["L", "R"],
      clamped: [],
      status: "Timeout",
      tTrigger: 5_000_000n,
      tRelease: 5_002_500n,
      left: {
        strobeRise: 5_000_400n,
        strobeFall: 5_002_000n,
        seqAtRise: 12,
        seqAtFall: 13,
        rise: { x: 100, y: -200 },
        fall: { x: 300, y: -400 },
      },
      right: {
        strobeRise: 0n,
        strobeFall: 0n,
        seqAtRise: 77,
        seqAtFall: 0,
        rise: { x: 0, y: 0 },
        fall: { x: 0, y: 0 },
      },
      maxLateWriteUs: 9,
    },
  ]);
  assert.deepEqual(faults, [
    { kind: "underrun", lane: "R", count: 3, at: 6_000_000n, seq: 55, value: -1310 },
    { kind: "logDropped", lane: null, count: 40, at: 0n, seq: 0, value: 0 },
  ]);
  assert.deepEqual(logs, ["hello from the fake"]);
  assert.equal(states[0].now, 7n);

  // An idle host keeps the lease with STATE reads.
  const before = device.stats.keepAlives;
  await sleep(Protocol.Limits.LEASE_US / 1000 + 1000);
  const idle = await fake.query();
  assert.equal(idle.enabled, true, "idle host kept the lease");
  assert(device.stats.keepAlives - before >= 4, `keep-alive reads: ${device.stats.keepAlives - before}`);
  assert(idle.received.filter((r) => r.prop === Prop.STATE && r.method === Method.GET).length >= 5);

  // A stalled JS thread lets the lease lapse; the disarm push decodes.
  const stall = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(stall, 0, 0, Protocol.Limits.LEASE_US / 1000 + 2000);
  await waitUntil(() => states.length === 2, 2000, "disarm push");
  assert.equal(states[1].enabled, false);
  assert.equal(states[1].disarm, "lease");
  const lapsed = await fake.query();
  assert.deepEqual(lapsed.pushes.map((p) => p.disarm), [2]);
  const keepAlivesAfter = device.stats.keepAlives;
  await sleep(1000);
  assert.equal(device.stats.keepAlives, keepAlivesAfter, "no keep-alive once disarmed");

  assert.deepEqual(await device.disable(), { enabled: false, profile: "baseline", grant: "notRequested" });
} finally {
  device.close();
}
assert.equal(device.connected, false);
await assert.rejects(device.state(), /closed/);
const silentDisable = async () => {
  const last = (await fake.query()).received.at(-1)!;
  return last.method === Method.SET && last.prop === Prop.ENABLE && last.seq === 0 && last.payload.join() === "0,0";
};
const deadline = Date.now() + 2000;
while (!(await silentDisable())) {
  assert(Date.now() < deadline, "close sends a silent ENABLE off");
  await sleep(10);
}
await fake.stop();
console.log("58-controller-device: handshake, decoding, native link, lease keep-alive and close OK");
