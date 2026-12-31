// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The controller calibration store against an in-memory controller: reading
// the manifest, BIND, every validity case, the writers, reassignment and
// restore from the host copy.

import { describe, expect, it } from "vitest";
import { ControllerStore, type HostCopy, type PendingWrites } from "@orchestrator/controller-store";
import {
  SLOTS,
  encodeRecord,
  type BindingPayload,
  type RecordInput,
  type RecordKind,
  type Subject,
} from "@lib/calibration-codec";
import { mirrorPayload, rigPayload, steeringPayload } from "@lib/controller-calibration";
import { makeStoreDevice, type StoreDevice } from "./helpers/fake-store-device";

const SERIALS = { L: 24044020, R: 24155467, C: 22011234 };
const TERMS10 = ["x^{3}", "x^{2} * y", "x * y^{2}", "y^{3}", "x^{2}", "x * y", "y^{2}", "x", "y", ""];
const TERMS6 = ["x^{2}", "x * y", "y^{2}", "x", "y", ""];

const id = (n: number) => n.toString(16).padStart(2, "0").repeat(16);

function steering(scale: number) {
  const cubic = (s: number) => ({ expansions: TERMS10, parameters: { x: TERMS10.map((_, i) => (i === 7 ? s : 0)), y: TERMS10.map((_, i) => (i === 8 ? s : 0)) } });
  const a2h = { expansions: TERMS6, parameters: Object.fromEntries(Array.from({ length: 9 }, (_, e) => [String(e), TERMS6.map((_, t) => (t === 5 ? (e % 4 === 0 ? 1 : 0) : 0))])) };
  return steeringPayload({ A2V: cubic(1 / scale), V2A: cubic(scale), A2H: a2h }, { x: 0.5, y: -0.5 }, 6);
}

const MIRROR = mirrorPayload({
  x: { resonanceHz: { value: 900, min: 850, max: 950 }, q: { value: 4, min: 3, max: 5 }, gainRadPerVolt: { value: 0.01, min: 0.009, max: 0.011 }, delayUs: { value: 20, min: 0, max: 50 }, tiltLimitRad: 0.1 },
  y: { resonanceHz: { value: 800, min: 750, max: 850 }, q: { value: 4, min: 3, max: 5 }, gainRadPerVolt: { value: 0.01, min: 0.009, max: 0.011 }, delayUs: { value: 20, min: 0, max: 50 }, tiltLimitRad: 0.1 },
  filter: { model: "bessel5", measuredHz: 120, profileHz: [120, 0], cornerPerSetting: 0.6 },
  voltageLimit: 85,
  slewVoltsPerMs: 40,
});

function record(kind: RecordKind, subject: Subject, n: number): RecordInput {
  const payload =
    kind === "mirror" ? MIRROR : kind === "steering" ? steering(subject === "L" ? 0.01 : 0.02) : rigPayload({ baseline_mm: 120, settle_time_us: 1500 });
  const cameraSerial = subject === "rig" ? 0 : SERIALS[subject];
  return { kind, subject, id: id(n), cameraSerial, payload } as RecordInput;
}

const RECORDS = [record("mirror", "L", 1), record("mirror", "R", 2), record("steering", "L", 3), record("steering", "R", 4), record("rig", "rig", 5)];

function binding(over: Partial<BindingPayload> = {}): RecordInput {
  const records = SLOTS.map(([k, s]) => RECORDS.find(r => r.kind === k && r.subject === s)?.id ?? null);
  const payload: BindingPayload = { serials: [SERIALS.L, SERIALS.R, SERIALS.C], revision: 3, reassigned: 0, records, ...over };
  return { kind: "binding", subject: "rig", id: id(9), cameraSerial: 0, payload };
}

function memoryCopy(): HostCopy & { data: Record<string, Record<string, string>> } {
  const data: Record<string, Record<string, string>> = {}, pending = new Map<string, PendingWrites | null>(), last = new Map<string, string>();
  return {
    loadLastBinding: async c => last.get(c) ?? null,
    saveLastBinding: async (c, id) => void last.set(c, id),
    saveLastSeen: async () => {},
    loadPending: async c => pending.get(c) ?? null,
    savePending: async (c, writes) => void pending.set(c, writes),
    data,
    load: async c => ({ ...(data[c] ?? {}) }),
    save: async (c, records) => {
      data[c] = { ...records };
    },
  };
}

function rig(opts: { seed?: boolean; binding?: RecordInput | null; hostCopy?: ReturnType<typeof memoryCopy> } = {}) {
  const fake = makeStoreDevice();
  if (opts.seed !== false) for (const r of RECORDS) fake.seed(encodeRecord(r));
  if (opts.binding !== null) fake.seed(encodeRecord(opts.binding ?? binding()));
  const controller = { device: fake.device as never, serialNumber: "19160280", connected: true, enabled: false };
  const hostCopy = opts.hostCopy ?? memoryCopy();
  const store = new ControllerStore(controller, { hostCopy, now: fake.clock.now, sleep: fake.clock.sleep });
  return { fake, controller, hostCopy, store };
}

async function ready(fake: StoreDevice, store: ControllerStore, serials: Partial<typeof SERIALS> = SERIALS) {
  await store.sync(true);
  fake.clock.advance(1000);
  return store.bind({ L: serials.L ?? null, R: serials.R ?? null, C: serials.C ?? null });
}

describe("ControllerStore reading", () => {
  it("lists every page and reads every record in chunks", async () => {
    const { fake, store, hostCopy } = rig();
    for (let n = 0; n < 4; n++) fake.seed(encodeRecord(record("steering", n % 2 ? "L" : "R", 20 + n)));
    fake.seed(encodeRecord(record("mirror", "L", 30)));
    const snap = await store.sync(true);
    expect(snap.records).toHaveLength(fake.records.length);
    expect(snap.records.map(r => r.status).every(s => s === "ok")).toBe(true);
    expect(snap.records.find(r => r.kind === "steering")!.decoded!.payload).toBeTruthy();
    expect(Object.keys(hostCopy.data["19160280"]!)).toHaveLength(fake.records.length);
  });

  it("reads the store again only when the revision or digest changed", async () => {
    const { fake, store } = rig();
    const read = fake.device.store;
    let calls = 0;
    fake.device.store = async (op: string, body?: Uint8Array) => (calls++, read(op, body));
    await store.sync();
    const first = calls;
    await store.sync();
    expect(calls).toBe(first);
    fake.seed(encodeRecord(record("rig", "rig", 40)));
    await store.sync();
    expect(calls).toBeGreaterThan(first);
  });
});

describe("ControllerStore validity", () => {
  it("is valid when every role matches and every bound record is good", async () => {
    const { fake, store } = rig();
    const snap = await ready(fake, store);
    expect(snap.validity).toEqual({ state: "valid", role: null, reason: null });
    expect(snap.binding!.roles.map(r => r.result)).toEqual(["match", "match", "match"]);
    expect(snap.records.filter(r => r.bound)).toHaveLength(RECORDS.length);
    expect(store.validRecords()!.size).toBe(RECORDS.length);
  });

  it("is invalid for a single role mismatch", async () => {
    const { fake, store } = rig();
    const snap = await ready(fake, store, { ...SERIALS, R: 99 });
    expect(snap.validity).toMatchObject({ state: "invalid", role: "R" });
    expect(snap.validity.reason).toMatch(/Camera R is 99; the calibration is bound to 24155467/);
    expect(store.validRecords()).toBeNull();
  });

  it("is invalid for a camera that is not open", async () => {
    const { fake, store } = rig();
    const snap = await ready(fake, store, { L: SERIALS.L, R: SERIALS.R });
    expect(snap.validity).toMatchObject({ state: "invalid", role: "C", reason: "Camera C (22011234) is not open" });
  });

  it("is invalid before a BIND in this connection", async () => {
    const { store } = rig();
    expect((await store.sync(true)).validity).toMatchObject({ state: "invalid", role: null, reason: "The cameras are not bound in this connection" });
  });

  it("is invalid without a binding record", async () => {
    const { fake, store } = rig({ binding: null });
    const snap = await ready(fake, store);
    expect(snap.validity).toMatchObject({ state: "invalid", role: "rig", reason: "No binding record on the controller" });
  });

  it("is invalid for a bound record with a bad CRC", async () => {
    const { fake, store } = rig();
    fake.statusOverride.set(id(3), "badCrc");
    const snap = await ready(fake, store);
    expect(snap.validity).toMatchObject({ state: "invalid", role: "L", reason: "Steering L record has a bad CRC" });
  });

  it("is invalid for a bound record of an unknown schema", async () => {
    const { fake, store } = rig();
    fake.statusOverride.set(id(2), "unknownSchema");
    const snap = await ready(fake, store);
    expect(snap.validity).toMatchObject({ state: "invalid", role: "R", reason: "Mirror R record has a schema this host does not know" });
  });

  it("is invalid for a missing bound record", async () => {
    const { fake, store } = rig();
    fake.records.splice(4, 1);
    const snap = await ready(fake, store);
    expect(snap.validity).toMatchObject({ state: "invalid", role: "rig", reason: "Rig record is missing" });
  });

  it("is invalid while the store is ignored", async () => {
    const { fake, store } = rig();
    fake.flags.storeIgnored = true;
    const snap = await ready(fake, store);
    expect(snap.validity).toMatchObject({ state: "invalid", role: null });
    expect(snap.validity.reason).toMatch(/ignores its store/);
    expect(snap.storeIgnored).toBe(true);
  });

  it("stays valid in safe mode but refuses writes", async () => {
    const { fake, store } = rig();
    fake.flags.safeMode = true;
    const snap = await ready(fake, store);
    expect(snap.validity.state).toBe("valid");
    expect(snap.safeMode).toBe(true);
    await expect(store.save([record("rig", "rig", 41)])).rejects.toThrow(/safe mode/);
    await expect(store.reassign("L", 1)).rejects.toThrow(/safe mode/);
  });

  it("ignores records the binding does not name", async () => {
    const { fake, store } = rig();
    fake.statusOverride.set(id(50), "unknownSchema");
    const camera = { width: 1, height: 1, fx: 1, fy: 1, cx: 0, cy: 0, distortion: [0, 0, 0, 0, 0] };
    fake.seed(encodeRecord({ kind: "camera", subject: "L", id: id(50), cameraSerial: SERIALS.L, payload: camera }));
    expect((await ready(fake, store)).validity.state).toBe("valid");
  });
});

describe("ControllerStore writers", () => {
  it("stores results, then a binding naming them, with commits 100 ms apart", async () => {
    const { fake, store } = rig({ seed: false, binding: null });
    await ready(fake, store);
    const snap = await store.save(RECORDS);
    expect(fake.commits).toHaveLength(RECORDS.length + 1);
    for (let i = 1; i < fake.commits.length; i++) expect(fake.commits[i]! - fake.commits[i - 1]!).toBeGreaterThanOrEqual(100);
    expect(snap.validity.state).toBe("valid");
    expect(snap.binding!.roles.map(r => r.bound)).toEqual([SERIALS.L, SERIALS.R, SERIALS.C]);
    expect(snap.binding!.revision).toBe(1);
  });

  it("replaces one slot and keeps the others in the binding", async () => {
    const { fake, store } = rig();
    await ready(fake, store);
    const snap = await store.save([record("steering", "L", 60)]);
    const bound = snap.records.filter(r => r.bound).map(r => r.id).sort();
    expect(bound).toEqual([id(1), id(2), id(4), id(5), id(60)].sort());
    expect(snap.binding!.revision).toBe(4);
    expect(snap.validity.state).toBe("valid");
  });

  it("refuses writes while the mirror output may be on", async () => {
    const { fake, store, controller } = rig();
    await ready(fake, store);
    (controller as { enabled: boolean }).enabled = true;
    await expect(store.save([record("rig", "rig", 41)])).rejects.toThrow(/Disable the mirror output/);
    await expect(store.format()).rejects.toThrow(/Disable the mirror output/);
    expect(fake.commits).toHaveLength(0);
  });

  it("waits out a throttled commit", async () => {
    const { fake, store } = rig();
    await ready(fake, store);
    const commit = fake.device.store;
    let throttled = false;
    fake.device.store = async (op: string, body?: Uint8Array) => {
      if (op === "commit" && !throttled) {
        throttled = true;
        throw Object.assign(new Error("Throttled"), { status: "Throttled" });
      }
      return commit(op, body);
    };
    await store.save([record("rig", "rig", 42)]);
    expect(throttled).toBe(true);
    expect(fake.commits).toHaveLength(2);
  });
});

describe("ControllerStore deferred writes", () => {
  const enable = (controller: { enabled: boolean }, on: boolean) => void (controller.enabled = on);

  it("keeps saves while enabled, the latest per kind and subject, and writes them on flush", async () => {
    const { fake, store, controller } = rig();
    await ready(fake, store);
    enable(controller, true);
    expect(await store.saveOrDefer([record("steering", "L", 60), record("rig", "rig", 61)])).toBe("pending");
    expect(await store.saveOrDefer([record("steering", "L", 62)])).toBe("pending");
    expect(store.snapshot().pending).toBe(2);
    await store.flush();
    expect(fake.commits).toHaveLength(0);
    enable(controller, false);
    await store.flush();
    const snap = store.snapshot();
    expect(snap.pending).toBe(0);
    expect(snap.records.filter(r => r.bound).map(r => r.id).sort()).toEqual([id(1), id(2), id(4), id(61), id(62)].sort());
    expect(snap.validity.state).toBe("valid");
  });

  it("saves at once while disabled", async () => {
    const { fake, store } = rig();
    await ready(fake, store);
    expect(await store.saveOrDefer([record("rig", "rig", 63)])).toBe("saved");
    expect(store.pending).toBe(0);
  });

  it("defers a save the controller refuses as busy", async () => {
    const { fake, store } = rig();
    await ready(fake, store);
    fake.flags.enabled = true;
    expect(await store.saveOrDefer([record("rig", "rig", 64)])).toBe("pending");
    fake.flags.enabled = false;
    await store.flush();
    expect(store.pending).toBe(0);
    expect(store.snapshot().records.find(r => r.kind === "rig")!.id).toBe(id(64));
  });

  it("keeps the records when the flush fails", async () => {
    const { fake, store, controller } = rig();
    await ready(fake, store);
    enable(controller, true);
    await store.saveOrDefer([record("rig", "rig", 65)]);
    enable(controller, false);
    fake.flags.safeMode = true;
    await store.sync(true);
    await expect(store.flush()).rejects.toThrow(/safe mode/);
    expect(store.pending).toBe(1);
  });

  it("writes what waits with a later save, whose own records count", async () => {
    const { fake, store, controller } = rig();
    await ready(fake, store);
    enable(controller, true);
    await store.saveOrDefer([record("rig", "rig", 66), record("steering", "R", 67)]);
    enable(controller, false);
    await store.save([record("rig", "rig", 68)]);
    expect(store.pending).toBe(0);
    expect(store.snapshot().records.filter(r => r.bound).map(r => r.id)).toEqual(expect.arrayContaining([id(67), id(68)]));
    expect(store.snapshot().records.find(r => r.kind === "rig")!.id).toBe(id(68));
  });

  it("leaves deferred records to the next store of the controller", async () => {
    const first = rig();
    await ready(first.fake, first.store);
    enable(first.controller, true);
    await first.store.saveOrDefer([record("rig", "rig", 69)]);
    const next = rig({ hostCopy: first.hostCopy });
    await next.store.resume();
    await ready(next.fake, next.store);
    expect(next.store.snapshot().pending).toBe(1);
    await next.store.flush();
    expect(next.store.snapshot().records.find(r => r.kind === "rig")!.id).toBe(id(69));
    expect(await first.hostCopy.loadPending("19160280")).toBeNull();
  });

  it("lets waiting records stand in their slots, and the Mirror records bound whatever the steering", async () => {
    const { fake, store, controller } = rig();
    await ready(fake, store);
    enable(controller, true);
    await store.saveOrDefer([{ ...record("steering", "L", 70), payload: steering(0.03) } as RecordInput, record("steering", "R", 71)]);
    const kinds = () => [...store.validRecords()!.values()].map(r => [r.header.kind, r.header.subject, r.header.id]);
    const want = [["mirror", "L", id(1)], ["mirror", "R", id(2)], ["steering", "L", id(70)], ["steering", "R", id(71)], ["rig", "rig", id(5)]].sort();
    expect(kinds().sort()).toEqual(want);
    enable(controller, false);
    await store.flush();
    expect(kinds().sort()).toEqual(want);
  });

  it("keeps the newest bytes of an ID, so a restore gives the last binding", async () => {
    const { fake, store } = rig();
    await ready(fake, store);
    await store.save([record("rig", "rig", 72)]);
    await store.save([record("rig", "rig", 5)]);
    await store.format();
    await store.restore();
    expect(store.snapshot().records.find(r => r.kind === "rig")!.id).toBe(id(5));
  });

  it("restores what was saved after a format, though its revision is lower", async () => {
    const { fake, store } = rig(), rigId = () => store.snapshot().records.find(r => r.kind === "rig")?.id;
    await ready(fake, store);
    await store.save([record("rig", "rig", 5)]);
    await store.format();
    await store.save([record("rig", "rig", 72)]);
    await store.format();
    await store.restore();
    expect(rigId()).toBe(id(72));
  });

  it("does not write what waits over a set the controller got from elsewhere, unless told to", async () => {
    const { fake, store, controller } = rig(), rigId = () => store.snapshot().records.find(r => r.kind === "rig")!.id;
    const enable = (enabled: boolean) => { (controller as { enabled: boolean }).enabled = fake.flags.enabled = enabled; };
    await ready(fake, store);
    enable(true);
    await store.saveOrDefer([record("rig", "rig", 72)]);
    enable(false);
    fake.seed(encodeRecord(record("rig", "rig", 73)));
    fake.seed(encodeRecord({ ...binding({ records: (binding().payload as BindingPayload).records.map(r => (r === id(5) ? id(73) : r)) }), id: id(74) }));
    await expect(store.flush()).rejects.toMatchObject({ code: "newer_on_controller" });
    expect(store.lastRefusal).toMatchObject({ code: "newer_on_controller" });
    expect(store.pending).toBe(1);
    // Nor after a reconnection.
    await store.resume();
    await store.sync(true);
    await expect(store.flush()).rejects.toMatchObject({ code: "newer_on_controller" });
    expect(rigId()).toBe(id(73));
    await store.flush({ replaceNewer: true });
    expect([rigId(), store.pending, store.lastRefusal]).toEqual([id(72), 0, null]);
  });
});

describe("ControllerStore reassignment", () => {
  it("binds the new serial and reports the role reassigned until it is recalibrated", async () => {
    const { fake, store } = rig();
    await ready(fake, store, { ...SERIALS, R: 777 });
    let snap = await store.reassign("R", 777);
    expect(fake.binds.find(b => b.reassign)).toEqual({ serials: [SERIALS.L, 777, SERIALS.C], reassign: true, role: "R" });
    expect(snap.validity).toEqual({ state: "reassigned", role: "R", reason: "Calibrated with a reassigned camera R" });
    expect(snap.binding!.roles[1]).toMatchObject({ bound: 777, open: 777, result: "match", reassigned: true });
    expect(snap.binding!.revision).toBe(4);
    expect(store.validRecords()).not.toBeNull();

    snap = await store.save([{ ...record("steering", "R", 70), cameraSerial: 777 }]);
    expect(snap.validity.state).toBe("valid");
    expect(snap.binding!.reassigned).toBe(0);
  });

  it("refuses a reassignment while enabled", async () => {
    const { fake, store, controller } = rig();
    await ready(fake, store);
    (controller as { enabled: boolean }).enabled = true;
    await expect(store.reassign("L", 5)).rejects.toThrow(/Disable the mirror output/);
  });
});

describe("ControllerStore host copy", () => {
  it("restores the newest binding and its records after a format", async () => {
    const { fake, store } = rig();
    await ready(fake, store);
    await store.format();
    let snap = await store.sync(true);
    expect(snap.records).toHaveLength(0);
    snap = await store.restore();
    expect(snap.records).toHaveLength(RECORDS.length + 1);
    expect(snap.validity.state).toBe("valid");
  });

  it("refuses a restore without a host copy of a binding", async () => {
    const { store } = rig({ binding: null });
    await store.sync(true);
    await expect(store.restore()).rejects.toThrow(/No host copy of a binding/);
  });

  it("keeps the copy per controller serial", async () => {
    const { fake, store, hostCopy } = rig();
    await ready(fake, store);
    expect(Object.keys(hostCopy.data)).toEqual(["19160280"]);
  });
});
