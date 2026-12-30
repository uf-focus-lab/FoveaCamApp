import { describe, expect, it } from "vitest";
import { encodeRecord } from "@lib/calibration-codec";
import type { CalibrationRecord } from "@lib/calibration-records";
import { getCameraKey } from "@lib/camera-config";
import { listedController, type ProbeCamera } from "@lib/orchestrator/probe";
import { lastController, rigCameras, rigStatus, type Binding } from "@lib/rig-status";

const camera = (serial: string, role?: string): ProbeCamera => ({ vendor: "FLIR", model: "BFS", serial, role });
const L = camera("101", "L"), C = camera("102", "C"), R = camera("103", "R");
const ID = "a".repeat(32), OTHER = "b".repeat(32);
const record = (of: ProbeCamera, id: string, day: string, points = 12) => ({
  id, inner: { kind: "extrinsic", dataset: Array(points).fill({}) },
  outer: { created: `${day}T10:00:00.000Z`, associations: [{ cameraKey: getCameraKey(of) }] },
}) as unknown as CalibrationRecord;
/** Serials by L, R, C; slot 2 is the left steering. */
const binding = (left: string | null = ID): Binding =>
  ({ serials: [101, 103, 102], records: [null, null, left, null, null, null, null, null] });

describe("listedController", () => {
  const ids = { vendorId: "16c0", productId: "0483" };
  it("finds it by both USB ids", () => {
    expect(listedController([{ vendorId: "16c0", productId: "0001" }, { ...ids, serialNumber: "42" }], ids)).toEqual({ found: true, serial: "42" });
    expect(listedController([{ vendorId: "16c0" }, {}], ids)).toEqual({ found: false, serial: null });
  });
});

describe("rigCameras", () => {
  it("keeps the first camera of a role, and names every other", () => {
    const twin = camera("104", "L"), none = camera("105");
    expect(rigCameras([L, twin, none, R])).toEqual({ byRole: { L, R }, others: [twin, none] });
  });
});

describe("rigStatus", () => {
  const records = [record(L, ID, "2026-12-01"), record(L, OTHER, "2026-12-20", 0)];
  const at = (bound: Binding | null, left = L) => rigStatus([left], null, records, null, bound).cameras.L;

  it("names the record in force, not an empty newer one", () => {
    expect(at(null)).toEqual({ record: { created: "2026-12-01T10:00:00.000Z", count: 12, computed: false }, stored: null });
  });
  it("tells what the controller held against it", () => {
    expect(at(binding())?.stored).toBe("same");
    expect(at(binding(OTHER))?.stored).toBe("differs");
    expect(at(binding(null))?.stored).toBe("none");
    expect(at(binding(), camera("999", "L"))).toEqual({ record: null, stored: 101 });
  });
  it("has no entry for a camera that is not connected", () => {
    expect(Object.keys(rigStatus([L, C, camera("105")], null, [], null, null).cameras)).toEqual(["L", "C"]);
  });
});

describe("lastController", () => {
  const payload = { ...binding(), revision: 7, reassigned: 0 };
  const bytes = btoa(String.fromCharCode(...encodeRecord({ kind: "binding", subject: "rig", id: OTHER, cameraSerial: 0, payload })));
  const store = (bound: string[], states: Record<string, { at: string }> = {}) => ({
    list: async (directory: string) => (directory === "controller-last-seen" ? Object.keys(states) : bound),
    read: async <T>([directory, serial]: string | string[]) =>
      (directory === "controller-records" ? { [OTHER]: bytes } : directory === "controller-last-seen" ? states[serial!] ?? null : OTHER) as T,
  });
  const serialOf = async (...args: Parameters<typeof lastController>) => (await lastController(...args))?.seen.serial;

  it("reads the host's copy of the binding", async () => {
    expect(await lastController(store(["42"]), null)).toMatchObject({ seen: { serial: "42" }, binding: binding() });
  });
  it("takes the listed one, else the latest seen, and does not guess", async () => {
    const states = { "42": { at: "2026-12-01" }, "43": { at: "2026-12-02" } };
    expect(await serialOf(store([], states), "42")).toBe("42");
    expect(await serialOf(store([], states), null)).toBe("43");
    expect(await serialOf(store(["42"]), "44")).toBeUndefined();
    expect(await serialOf(store(["42", "43"]), null)).toBeUndefined();
  });
});
