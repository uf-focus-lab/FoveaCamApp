// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Calibration results through the controller and back: the writers'
// conversions, the loader's view of the stored set, and the loading order
// (valid controller records first, local records second).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const docs = new Map<string, unknown>();
vi.mock("@orchestrator/store-hub", () => ({
  read: async (path: string[], fallback: unknown) => (docs.has(path.join("/")) ? structuredClone(docs.get(path.join("/"))) : fallback),
  write: async (path: string[], value: unknown) => void docs.set(path.join("/"), value),
  list: async () => [],
  subscribe: () => () => {},
  subscribeDirectory: () => () => {},
}));

import { ControllerStore, setActiveControllerStore } from "@orchestrator/controller-store";
import { controllerRecord, saveToController, storedCalibrationFor, storeHubHostCopy, type ControllerResult } from "@orchestrator/controller-calibration";
import { loadConversions, loadMotionCalibration } from "@orchestrator/calibration";
import { makeMat } from "@lib/mat";
import { makeStoreDevice } from "./helpers/fake-store-device";

const CAMERAS = { L: "24044020", R: "24155467", C: "22011234" };
const TERMS10 = ["x^{3}", "x^{2} * y", "x * y^{2}", "y^{3}", "x^{2}", "x * y", "y^{2}", "x", "y", ""];
const TERMS6 = ["x^{2}", "x * y", "y^{2}", "x", "y", ""];
const linear = (sx: number, sy: number) => ({
  expansions: TERMS10,
  parameters: { x: TERMS10.map((_, i) => (i === 7 ? sx : 0)), y: TERMS10.map((_, i) => (i === 8 ? sy : 0)) },
});
const A2H = { expansions: TERMS6, parameters: Object.fromEntries(Array.from({ length: 9 }, (_, e) => [String(e), TERMS6.map((_, t) => (t === 3 ? e : t === 5 ? 1 : 0))])) };
const MIRROR = {
  x: { resonanceHz: { value: 900, min: 850, max: 950 }, q: { value: 4, min: 3, max: 5 }, gainRadPerVolt: { value: 0.0125, min: 0.01, max: 0.015 }, delayUs: { value: 20, min: 0, max: 50 }, tiltLimitRad: 0.125 },
  y: { resonanceHz: { value: 800, min: 750, max: 850 }, q: { value: 4, min: 3, max: 5 }, gainRadPerVolt: { value: 0.0125, min: 0.01, max: 0.015 }, delayUs: { value: 20, min: 0, max: 50 }, tiltLimitRad: 0.125 },
  filter: { model: "bessel5" as const, measuredHz: 120, profileHz: [120, 0] as [number, number], cornerPerSetting: 0.625 },
  voltageLimit: 85,
  slewVoltsPerMs: 40,
};

const RESULTS: ControllerResult[] = [
  { kind: "steering", role: "L", camera: CAMERAS.L, id: "a1".repeat(16), fit: { A2V: linear(100, 50), V2A: linear(0.01, 0.02), A2H }, drift: { x: 0.25, y: -0.5 }, magnification: 6 },
  { kind: "steering", role: "R", camera: CAMERAS.R, id: "a2".repeat(16), fit: { A2V: linear(50, 25), V2A: linear(0.02, 0.04), A2H }, magnification: null },
  {
    kind: "camera", role: "C", camera: CAMERAS.C, id: "a3".repeat(16),
    calibration: { sensor_size: { width: 1440, height: 1080 }, camera_matrix: makeMat(Float64Array.of(1200, 0, 720, 0, 1200, 540, 0, 0, 1), [3, 3]), dist_coeffs: makeMat(Float64Array.of(-0.125, 0.0625, 0, 0, 0), [1, 5]) },
  },
  { kind: "rig", config: { baseline_mm: 120, settle_time_us: 1500, delay_compensation_ms: -2 } },
  { kind: "mirror", role: "L", record: MIRROR },
  { kind: "mirror", role: "R", record: MIRROR },
];

async function connected() {
  const fake = makeStoreDevice();
  const store = new ControllerStore(
    { device: fake.device as never, serialNumber: "19160280", connected: true, enabled: false },
    { hostCopy: storeHubHostCopy, now: fake.clock.now, sleep: fake.clock.sleep },
  );
  await store.sync(true);
  await store.bind({ L: Number(CAMERAS.L), R: Number(CAMERAS.R), C: Number(CAMERAS.C) });
  fake.clock.advance(1000);
  return { fake, store };
}

const camera = (serial: string) => ({ vendor: "FLIR", model: "BFS", serial }) as never;

beforeEach(() => docs.clear());
afterEach(() => setActiveControllerStore(null));

describe("controller writers", () => {
  it("derives an ID for a result without a host record by the record hashing rule", async () => {
    const rig = await controllerRecord(RESULTS[3]!);
    expect(rig.id).toMatch(/^[0-9a-f]{32}$/);
    expect((await controllerRecord(RESULTS[3]!)).id).toBe(rig.id);
    expect((await controllerRecord({ ...(RESULTS[3] as Extract<ControllerResult, { kind: "rig" }>), config: { baseline_mm: 121 } })).id).not.toBe(rig.id);
  });

  it("binds the cameras the results belong to", async () => {
    const { store } = await connected();
    expect(await saveToController(RESULTS, store)).toBe("saved");
    const snap = store.snapshot();
    expect(snap.validity.state).toBe("valid");
    expect(snap.binding!.roles.map(r => r.bound)).toEqual([24044020, 24155467, 22011234]);
    expect(docs.has("controller-records/19160280")).toBe(true);
  });

  it("defers while the drivers are on and writes on the next disable", async () => {
    const { fake, store } = await connected();
    const controller = store.controller as { enabled: boolean };
    controller.enabled = true;
    expect(await saveToController(RESULTS, store)).toBe("pending");
    expect(store.snapshot().pending).toBe(RESULTS.length);
    expect(fake.commits).toHaveLength(0);
    controller.enabled = false;
    await store.flush();
    expect(store.snapshot()).toMatchObject({ pending: 0, validity: { state: "valid" } });
  });

  it("refuses without a controller", async () => {
    await expect(saveToController(RESULTS, null)).rejects.toThrow(/No controller/);
  });
});

describe("stored calibration", () => {
  it("rebuilds the fits, the intrinsic, the rig values and the mirror model", async () => {
    const { store } = await connected();
    await saveToController(RESULTS, store);
    const stored = (await storedCalibrationFor(CAMERAS, store))!;
    expect(stored.LE!.A2V.predict({ x: 0.5, y: 2 })).toEqual({ x: 50, y: 100 });
    expect(stored.LE!.V2A.expansions).toEqual(TERMS10);
    expect(stored.LE!.magnification).toBe(6);
    expect(stored.RE!.magnification).toBeUndefined();
    expect(Array.from(stored.LE!.A2H.predict({ x: 2, y: 0 }))).toEqual([1, 3, 5, 7, 9, 11, 13, 15, 17]);
    expect(stored.CI!.undistort!.focal).toEqual({ x: 1200, y: 1200 });
    expect(stored.config).toMatchObject({ drift_l: { x: 0.25, y: -0.5 }, baseline_mm: 120, settle_time_us: 1500, delay_compensation_ms: -2 });
    expect(stored.mirror![1].x.resonanceHz).toEqual({ value: 900, min: 850, max: 950 });
    expect(stored.mirror![0].filter).toEqual(MIRROR.filter);
  });

  it("binds other cameras before answering and has nothing for them", async () => {
    const { fake, store } = await connected();
    await saveToController(RESULTS, store);
    fake.clock.advance(1000);
    expect(await storedCalibrationFor({ ...CAMERAS, R: "1234" }, store)).toBeNull();
    expect(fake.binds.at(-1)!.serials).toEqual([24044020, 1234, 22011234]);
  });
});

describe("loading order", () => {
  it("loads valid controller records without the local records", async () => {
    const { store } = await connected();
    await saveToController(RESULTS, store);
    setActiveControllerStore(store);
    const inputs = await loadConversions(camera(CAMERAS.L), camera(CAMERAS.C), camera(CAMERAS.R));
    expect(inputs.LE.A2V.predict({ x: 1, y: 1 })).toEqual({ x: 100, y: 50 });
    expect(inputs.CI.undistort).not.toBeNull();
    expect(inputs.config.baseline_mm).toBe(120);
  });

  it("falls back to local records while the stored set is invalid", async () => {
    const { store } = await connected();
    await saveToController(RESULTS, store);
    setActiveControllerStore(store);
    await expect(loadConversions(camera(CAMERAS.L), camera(CAMERAS.C), camera("999"))).rejects.toThrow(/extrinsic/i);
  });

  it("takes the mirror model from the controller", async () => {
    const { store } = await connected();
    await saveToController(RESULTS, store);
    setActiveControllerStore(store);
    const leases = { L: { camera: camera(CAMERAS.L) }, C: { camera: camera(CAMERAS.C) }, R: { camera: camera(CAMERAS.R) } };
    const inputs = await loadConversions(leases.L.camera, leases.C.camera, leases.R.camera);
    const { calibration } = await loadMotionCalibration(
      { leases, inputs, baselineMm: 120, configPath: ["triples", "x"] } as never,
      { serialNumber: "19160280", firmware: null, bias: 90 },
    );
    expect(calibration.mirror!.records[0].voltageLimit).toBe(85);
    expect(calibration.lagUs).toBeUndefined();
    expect(calibration.geometry).toEqual({ baselineMm: 120 });
  });
});
