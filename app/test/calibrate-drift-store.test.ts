// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// The drift a marker shows, the eyes Update takes it from, and where it is stored.

import { describe, expect, it, vi } from "vitest";
import { markerDrift, steeringOf, steeringResults, storeDrift, updatedDrifts } from "@modules/calibrate-drift/drift-store";

const near = (value: number) => expect.closeTo(value, 12);
const saved = { L: { x: 0.01, y: -0.02 }, R: { x: -0.03, y: 0.04 } }, measured = { L: { x: 1, y: 1 }, R: { x: 2, y: 2 } };

it("the drift is what the marker's angle has over the mirror's raw angle, with the saved roll", () => {
  expect(markerDrift({ x: 0.2, y: -0.1 }, { x: 0.19, y: -0.08 }, null)).toEqual({ x: near(0.01), y: near(-0.02) });
  expect(markerDrift({ x: 0.2, y: -0.1 }, { x: 0.19, y: -0.08 }, { x: 5, y: 5, roll: 0.01 })).toMatchObject({ roll: 0.01 });
  expect(markerDrift(null, { x: 0, y: 0 }, saved.L)).toBeNull();
  expect(markerDrift({ x: 0, y: 0 }, null, saved.L)).toBeNull();
});

it("Update takes the asked eyes that hold their marker, and leaves the others as saved", () => {
  const both = { L: true, R: true };
  expect(updatedDrifts("ALL", both, measured, saved)).toEqual(measured);
  expect(updatedDrifts("L", both, measured, saved)).toEqual({ L: measured.L, R: saved.R });
  expect(updatedDrifts("R", both, measured, saved)).toEqual({ L: saved.L, R: measured.R });
  expect(updatedDrifts("ALL", { L: false, R: true }, measured, saved)).toEqual({ L: saved.L, R: measured.R });
});

it("backlog: Update of a locked eye without a wide marker stores null and erases the saved drift", () => {
  const unseen = { L: markerDrift(null, { x: 0, y: 0 }, saved.L), R: measured.R };
  expect(updatedDrifts("L", { L: true, R: true }, unseen, saved)).toEqual({ L: null, R: saved.R });
});

it("the controller's steering is in force; the host's stands for it only where they agree or one is missing", () => {
  expect(steeringOf({ L: "a", R: "b" }, { L: "a", R: "b" })).toEqual({ ids: { L: "a", R: "b" }, hosts: true });
  expect(steeringOf({ L: undefined, R: undefined }, { L: "a", R: "b" })).toEqual({ ids: { L: "a", R: "b" }, hosts: true });
  expect(steeringOf({ L: "a", R: "b" }, { L: undefined, R: undefined })).toEqual({ ids: { L: "a", R: "b" }, hosts: true });
  expect(steeringOf({ L: "old", R: "b" }, { L: "a", R: "b" })).toEqual({ ids: { L: "old", R: "b" }, hosts: false });
  expect(steeringOf({ L: "a", R: "old" }, { L: "a", R: "b" })).toEqual({ ids: { L: "a", R: "old" }, hosts: false });
});

const linear = { expansions: ["x"], parameters: { x: [1], y: [1] } };
const fit = { A2V: linear, V2A: linear, A2H: linear };
const camera = (serial: string) => ({ camera: { serial } });
const rig = {
  leases: { L: camera("sl"), C: camera("sc"), R: camera("sr") },
  inputs: { LE: { ...fit, magnification: 6 }, RE: fit },
  configPath: ["triples", "abc"],
} as unknown as Parameters<typeof storeDrift>[0];
const ids = { L: "a", R: "b" };

it("the controller gets each eye's own fit, record and drift", () => {
  expect(steeringResults(rig, ids, { L: saved.L, R: null })).toEqual([
    { kind: "steering", role: "L", camera: "sl", id: "a", fit: rig.inputs.LE, drift: saved.L, magnification: 6 },
    { kind: "steering", role: "R", camera: "sr", id: "b", fit: rig.inputs.RE, drift: undefined, magnification: null },
  ]);
  expect(() => steeringResults(rig, { L: "a", R: undefined }, saved)).toThrow("no extrinsic record for R");
  const unfitted = { ...rig, inputs: { ...rig.inputs, LE: { ...fit, A2H: {} } } } as unknown as typeof rig;
  expect(() => steeringResults(unfitted, ids, saved)).toThrow("no extrinsic record for L");
});

describe("storing", () => {
  function store(hosts: boolean, controller: () => Promise<void> = async () => {}) {
    const to = { steeringInForce: async () => ({ ids, hosts }), update: vi.fn(async () => {}), saveToController: vi.fn(controller) };
    const warn = vi.fn();
    return { ...to, warn, run: () => storeDrift(rig, saved, warn, to as never) };
  }
  const refuse = async () => { throw new Error("no room"); };

  it("writes only the drift keys of the triple config, and the controller's copy", async () => {
    const s = store(true);
    await s.run();
    expect(s.update).toHaveBeenCalledExactlyOnceWith(["triples", "abc"], { drift_l: saved.L, drift_r: saved.R });
    expect(s.saveToController).toHaveBeenCalledExactlyOnceWith(steeringResults(rig, ids, saved));
    expect(s.warn).not.toHaveBeenCalled();
  });

  it("measured on the controller's own steering, stays with that steering", async () => {
    const s = store(false);
    await s.run();
    expect(s.update).not.toHaveBeenCalled();
    expect(s.saveToController).toHaveBeenCalledOnce();
  });

  it("a controller that refuses only warns while the host keeps the drift, and fails when nobody does", async () => {
    const kept = store(true, refuse), lost = store(false, refuse);
    await kept.run();
    expect(kept.warn).toHaveBeenCalledExactlyOnceWith("Saved locally; controller copy not written: no room");
    await expect(lost.run()).rejects.toMatchObject({ code: "not_saved", message: "The controller did not take the drift: no room" });
    expect(lost.warn).not.toHaveBeenCalled();
  });
});
