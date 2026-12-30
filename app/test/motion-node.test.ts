// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The motion node: one owner per eye, the drivers on only while a lease asks,
// every teardown path disarmed, refusals surfaced, the profile following the
// controller's grant.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Calibration, Motion, Options } from "core/Motion";
import {
  MotionNode,
  motionNode,
  setMotionNodeForTest,
  type LeaseFault,
  type NativeTrackSource,
} from "@orchestrator/motion-node";
import { defineResourceSession } from "@orchestrator/resource-session";
import { Channel, defineContract } from "@lib/orchestrator/protocol";
import { createEndpointPair } from "./fake-endpoint";
import { followWithRefusals } from "@orchestrator/motion-session";
import { quiesceController } from "@orchestrator/sessions/controller";
import { setActiveController } from "@orchestrator/controller";
import { ControllerStore, setActiveControllerStore } from "@orchestrator/controller-store";
import { encodeRecord, type RecordInput } from "@lib/calibration-codec";
import { rigPayload } from "@lib/controller-calibration";
import { makeStoreDevice } from "./helpers/fake-store-device";
import { graphReport, setGraph } from "@orchestrator/graph";
import { memoryGraph } from "./helpers/memory-graph";
import { onReport } from "@orchestrator/diagnostics";
import {
  exposureRecord,
  makeFakeDevice,
  makeFakeMotion,
  plannerFault,
  settle,
  type FakeDevice,
  type FakeMotion,
} from "./helpers/fake-device";

let node: MotionNode;
let motions: FakeMotion[];
let device: FakeDevice;
const reports: string[] = [];

let opened: (Options | undefined)[] = [];

function motion(): FakeMotion {
  return motions.at(-1)!;
}

beforeEach(() => {
  setGraph(memoryGraph());
  motions = [];
  opened = [];
  node = new MotionNode({
    open: (_controller, options) => {
      opened.push(options);
      const m = makeFakeMotion();
      motions.push(m);
      return m as unknown as Motion;
    },
  });
  device = makeFakeDevice();
  node.bindController(device as never);
  reports.length = 0;
  onReport((_scope, message) => reports.push(message));
});

afterEach(() => {
  node.dispose();
  setActiveController(null);
  setActiveControllerStore(null);
});

const VOLTS = { x: 1, y: 2 };
const STEERED: Calibration = { id: "steered", eyeModels: ["identity", "identity"], geometry: { baselineMm: 120 } };

describe("MotionNode binding", () => {
  it("opens the stream with the controller's grant and the identity calibration", () => {
    expect(motion().setProfile).toHaveBeenCalledWith("baseline");
    expect(motion().setCalibration).toHaveBeenCalledWith(expect.objectContaining({ id: "identity" }));
  });

  it("repeats laps until asked, and changes a live stream and the next", () => {
    expect(opened.at(-1)).toMatchObject({ laps: "repeated" });
    node.setLaps("repeated");
    expect(motion().setLaps).not.toHaveBeenCalled();
    node.setLaps("streamed");
    expect(motion().setLaps).toHaveBeenLastCalledWith("streamed");
    node.bindController(makeFakeDevice() as never);
    expect(opened.at(-1)).toMatchObject({ laps: "streamed" });
  });

  it("follows every later grant", () => {
    device.grantProfile({ profile: "lifted", grant: "granted" });
    expect(motion().setProfile).toHaveBeenLastCalledWith("lifted");
    device.grantProfile({ profile: "baseline", grant: "bindMismatch" });
    expect(motion().setProfile).toHaveBeenLastCalledWith("baseline");
  });

  it("opens with lifted when the controller already holds a lifted grant", () => {
    const lifted = makeFakeDevice();
    lifted.grant = { profile: "lifted", grant: "granted" };
    node.bindController(lifted as never);
    expect(motions[0]!.close).toHaveBeenCalledOnce();
    expect(motion().setProfile).toHaveBeenCalledWith("lifted");
  });

  it("re-applies the calibration on a reconnect", async () => {
    const lease = node.acquire("app");
    lease.setCalibration(STEERED);
    await node.unbindController();
    node.bindController(makeFakeDevice() as never);
    expect(motion().setCalibration).toHaveBeenCalledWith(STEERED);
  });

  it("declares the controller graph node with the motion meter while bound", async () => {
    const lease = node.acquire("app", { from: "win/app/pid" });
    const controller = () => graphReport().find((r) => r.id === "controller");
    expect(controller()).toMatchObject({ kind: "controller", inputs: [{ from: "win/app/pid", port: "app" }] });
    await lease.release();
    expect(controller()!.inputs).toEqual([]);
  });
});

it("a stop of the planner's own halts what was sent before its fault arrived; a closed stream has nothing to halt", () => {
  const { follow, halt, emitFault } = motion();
  node.acquire("app").follow("L", { volts: VOLTS });
  expect(halt).not.toHaveBeenCalled();
  emitFault(plannerFault({ lane: null, kind: "hostStale" }));
  expect(halt.mock.calls).toEqual([[]]);
  expect(halt.mock.invocationCallOrder[0]).toBeGreaterThan(follow.mock.invocationCallOrder[0]!);
  emitFault(plannerFault({ lane: null, kind: "closed" }));
  expect(halt).toHaveBeenCalledOnce();
});

it("a follow between the planner's own stop and its fault is sent to none; a target out of range is still refused", () => {
  const lease = node.acquire("app"), refused = vi.fn(), follower = followWithRefusals("app", refused);
  const answer = (code: string) => motion().follow.mockImplementationOnce(() => { throw Object.assign(new Error(code), { code }); });
  answer("Superseded");
  expect(follower.follow(lease, "both", { volts: VOLTS })).toBe(false);
  expect([refused.mock.calls, reports]).toEqual([[], []]);
  answer("Range");
  expect(follower.follow(lease, "L", { volts: VOLTS })).toBe(false);
  expect(refused).toHaveBeenCalledOnce();
});

describe("an eye stands from a halt until a command names it", () => {
  const PAIR = { volts: [{ x: 1, y: 0 }, { x: 2, y: 0 }] as [typeof VOLTS, typeof VOLTS] };
  const RING = { shape: { kind: "ring", periodUs: 10_000, ampRad: 1 } } as const;
  const halt = async () => { await node.operator(false); await node.operator(true); };

  it("a send goes to the eyes that do not stand, and says which; a direction goes to both or to none", async () => {
    const lease = node.acquire("app");
    await halt();
    expect([lease.halted, lease.follow("both", PAIR)]).toEqual([true, []]);
    expect(lease.wake("L")).toEqual(["L"]);
    expect(lease.wake("L")).toEqual([]);
    expect([lease.halted, lease.moving("both")]).toEqual([false, ["L"]]);
    expect(lease.follow("R", { volts: VOLTS })).toEqual([]);
    expect(lease.follow("both", { angles: VOLTS, distanceMm: 900 })).toEqual([]);
    expect(motion().follow).not.toHaveBeenCalled();
    expect(lease.follow("both", PAIR)).toEqual(["L"]);
    expect(motion().follow.mock.calls).toEqual([["L", { volts: PAIR.volts[0] }]]);
    lease.wake("both");
    expect(lease.follow("both", PAIR)).toEqual(["L", "R"]);
    expect(motion().follow).toHaveBeenLastCalledWith("both", PAIR);
  });

  it("no command wakes it while the output is off, not even opening; opening with it on does", async () => {
    const lease = node.acquire("app");
    await node.operator(false);
    expect(lease.wake("both")).toEqual([]);
    await lease.release();
    const second = node.acquire("next");
    expect(second.halted).toBe(true);
    await node.operator(true);
    expect(second.halted).toBe(true);
    await second.release();
    expect(node.acquire("last").halted).toBe(false);
  });

  // By who stood: nobody, L, R, both. "x" is refused, "Superseded"; the stream then never gets it.
  it.each([
    ["scan", "L",    "ok", "x",  "ok", "x"],
    ["scan", "R",    "ok", "ok", "x",  "x"],
    ["scan", "both", "ok", "x",  "x",  "x"],
    ["visits", "L",    "ok", "x",  "ok", "x"],
    ["visits", "R",    "ok", "ok", "x",  "x"],
    ["visits", "both", "ok", "x",  "x",  "x"],
  ] as const)("%s of %s", async (verb, eye, ...expected) => {
    const lease = node.acquire("app"), sent = motion()[verb];
    for (const [i, stands] of ["", "L", "R", "LR"].entries()) {
      await halt();
      for (const lane of ["L", "R"] as const) if (!stands.includes(lane)) lease.wake(lane);
      sent.mockClear();
      const answer = await (verb === "scan" ? lease.scan(eye, RING) : lease.visits([{ eye } as never]))
        .then(() => "ok", (error) => error.code === "Superseded" ? "x" : error);
      expect([stands, answer, sent.mock.calls.length]).toEqual([stands, expected[i], expected[i] === "ok" ? 1 : 0]);
      expect(lease.moving("both").join("")).toBe(["LR", "R", "L", ""][i]);
    }
  });

  it("a scan's edit that a halt overtook leaves nothing in the stream for the next command to fly", async () => {
    const lease = node.acquire("app");
    await lease.scan("L", RING);
    await lease.scan("R", RING);
    const armed = Promise.withResolvers<void>();
    const edit = armed.promise.then(() => lease.scan("R", RING));
    await node.operator(false);
    armed.resolve();
    await expect(edit).rejects.toMatchObject({ code: "Superseded" });
    await node.operator(true);
    motion().scan.mockClear();
    lease.wake("L");
    expect(lease.follow("L", { volts: VOLTS })).toEqual(["L"]);
    expect(motion().scan).not.toHaveBeenCalled();
    expect(motion().follow.mock.calls).toEqual([["L", { volts: VOLTS }]]);
    lease.wake("both"); // Start
    await lease.scan("R", RING);
    expect(motion().scan).toHaveBeenCalledOnce();
  });

  it("a native source is not linked to it, nor linked again by a reconnect", async () => {
    const lease = node.acquire("app");
    const servo = lease.drive("L", "servo/L");
    await node.unbindController();
    node.bindController(makeFakeDevice() as never);
    lease.drive("R", "servo/R");
    expect(motion().linkSetpoint).not.toHaveBeenCalled();
    lease.wake("both");
    servo();
    lease.drive("L", "servo/L");
    expect(motion().linkSetpoint.mock.calls).toEqual([["L", "servo/L"]]);
  });
});

describe("MotionNode ownership", () => {
  it("gives each eye one owner", async () => {
    const left = node.acquire("a", { eyes: "L" });
    expect(() => node.acquire("b", { eyes: "L" })).toThrow(/held by a/);
    expect(() => node.acquire("b")).toThrow(/held by a/);
    const right = node.acquire("b", { eyes: "R" });
    expect(node.owners()).toEqual({ L: "a", R: "b" });
    await left.release();
    expect(node.owners()).toEqual({ L: null, R: "b" });
    await right.release();
  });

  it("refuses commands on an eye the lease does not hold", async () => {
    const left = node.acquire("a", { eyes: "L" });
    expect(() => left.follow("R", { volts: VOLTS })).toThrow(/does not hold the R/);
    expect(() => left.follow("both", { volts: VOLTS })).toThrow(/does not hold the R/);
    expect(() => left.expose({ cameras: ["R"], pulseUs: 100 })).toThrow(/does not hold the R/);
    await expect(left.visits([{ target: { volts: VOLTS } }])).rejects.toThrow(/does not hold the R/);
    left.follow("L", { volts: VOLTS });
    left.expose({ cameras: ["C", "L"], pulseUs: 100 });
    expect(motion().follow).toHaveBeenCalledWith("L", { volts: VOLTS });
  });

  it("lets only a lease holding both eyes change the calibration", () => {
    const left = node.acquire("a", { eyes: "L" });
    expect(() => left.setCalibration(STEERED)).toThrow(/both eyes/);
    expect(motion().setCalibration).toHaveBeenCalledTimes(1);
  });

  it("returns to the identity calibration when the last lease leaves", async () => {
    const lease = node.acquire("app");
    lease.setCalibration(STEERED);
    expect(node.calibrationId).toBe("steered");
    await lease.release();
    expect(node.calibrationId).toBe("identity");
    expect(motion().setCalibration).toHaveBeenLastCalledWith(expect.objectContaining({ id: "identity" }));
  });

  it("halts both lanes when the releasing lease held every eye", async () => {
    const lease = node.acquire("app");
    lease.follow("both", { volts: VOLTS });
    await lease.release();
    expect(motion().halt).toHaveBeenCalledOnce();
  });

  it("holds only its own eye when another session still drives the other", async () => {
    const left = node.acquire("a", { eyes: "L" });
    node.acquire("b", { eyes: "R" });
    motion().setPose({
      controllerUs: 0,
      left: { d: { x: 0, y: 0 }, volts: { x: 3, y: 4 }, rate: { x: 0, y: 0 }, held: false, mirror: null },
      right: { d: { x: 0, y: 0 }, volts: { x: 5, y: 6 }, rate: { x: 0, y: 0 }, held: false, mirror: null },
    });
    await left.release();
    expect(motion().halt).not.toHaveBeenCalled();
    expect(motion().hold).toHaveBeenCalledWith("L");
    expect(motion().hold).not.toHaveBeenCalledWith("R");
  });

  it("halts one eye on its own lane and holds on request", () => {
    const both = node.acquire("a");
    both.halt("R");
    expect(motion().halt).toHaveBeenCalledWith("R");
    both.halt();
    expect(motion().halt).toHaveBeenLastCalledWith();
    both.hold("L");
    expect(motion().hold).toHaveBeenCalledWith("L");
  });

  it("halts only its own lane while another owner drives", () => {
    const left = node.acquire("a", { eyes: "L" });
    node.acquire("b", { eyes: "R" });
    left.halt();
    expect(motion().halt).toHaveBeenCalledWith("L");
    expect(motion().halt).not.toHaveBeenCalledWith("R");
    expect(() => left.halt("R")).toThrow(/does not hold the R/);
    expect(() => left.hold("R")).toThrow(/does not hold the R/);
  });

  it("cancels only its own exposure requests", () => {
    const left = node.acquire("a", { eyes: "L" });
    const right = node.acquire("b", { eyes: "R" });
    const mine = left.expose({ cameras: ["L"], pulseUs: 1000, rateHz: 100 });
    right.cancelExposure(mine);
    expect(motion().cancelExposure).not.toHaveBeenCalled();
    left.cancelExposure(mine);
    expect(motion().cancelExposure).toHaveBeenCalledWith(mine);
  });

  it("refuses every command after release", async () => {
    const lease = node.acquire("app");
    await lease.release();
    expect(() => lease.follow("L", { volts: VOLTS })).toThrow(/released/);
    await expect(lease.energize()).rejects.toThrow(/released/);
  });

  it("refuses commands while no controller is bound", async () => {
    const lease = node.acquire("app");
    await node.unbindController();
    expect(() => lease.follow("L", { volts: VOLTS })).toThrow(/No controller/);
    expect(lease.poseAt(0n)).toBeNull();
  });
});

describe("MotionNode tracks", () => {
  it("drops a lease's tracks on release and keeps track IDs exclusive", async () => {
    const a = node.acquire("a", { eyes: "L" });
    const b = node.acquire("b", { eyes: "R" });
    expect(a.setTrack(7, { direction: { x: 0, y: 0 }, atNs: 0n })).toBe(700);
    expect(() => b.setTrack(7, { direction: { x: 0, y: 0 }, atNs: 0n })).toThrow(/held by a/);
    await a.release();
    expect(motion().dropTrack).toHaveBeenCalledWith(7);
    b.setTrack(7, { direction: { x: 0, y: 0 }, atNs: 0n });
    await b.release();
  });

  it("links a native track source, relinks it on reconnect and unlinks it on release", async () => {
    const lease = node.acquire("app");
    const source = { motion_out: {} } as unknown as NativeTrackSource;
    lease.attachTrackSource(3, source);
    const first = motion();
    expect(first.linkTrack).toHaveBeenCalledExactlyOnceWith(3, source);
    const firstUnlink = first.linkTrack.mock.results[0]!.value;
    await node.unbindController();
    expect(firstUnlink).toHaveBeenCalledOnce();
    node.bindController(makeFakeDevice() as never);
    expect(motion().linkTrack).toHaveBeenCalledExactlyOnceWith(3, source);
    const secondUnlink = motion().linkTrack.mock.results[0]!.value;
    await lease.release();
    expect(secondUnlink).toHaveBeenCalledOnce();
    expect(firstUnlink).toHaveBeenCalledOnce();
    expect(motion().dropTrack).toHaveBeenCalledWith(3);
  });
  it("links exposures to a brick, relinks them on reconnect and unlinks on release or on request", async () => {
    const lease = node.acquire("app");
    const unlinkFirst = lease.linkExposures("L", "camera/l/raster-stack/1");
    lease.linkExposures("R", "camera/r/raster-stack/1");
    const first = motion();
    expect(first.linkExposures.mock.calls).toEqual([["L", "camera/l/raster-stack/1"], ["R", "camera/r/raster-stack/1"]]);
    const [left, right] = first.linkExposures.mock.results.map(r => r.value);
    unlinkFirst();
    expect(left).toHaveBeenCalledOnce();
    await node.unbindController();
    expect(right).toHaveBeenCalledOnce();
    node.bindController(makeFakeDevice() as never);
    expect(motion().linkExposures).toHaveBeenCalledExactlyOnceWith("R", "camera/r/raster-stack/1");
    const relinked = motion().linkExposures.mock.results[0]!.value;
    await lease.release();
    expect(relinked).toHaveBeenCalledOnce();
    expect(left).toHaveBeenCalledOnce();
  });

  it("links poses to homography bricks, relinks them on reconnect and unlinks on release or on request", async () => {
    const lease = node.acquire("app");
    const unlinkLeft = lease.linkPose("L", "camera/l/undistort");
    lease.linkPose("R", "camera/r/undistort");
    const first = motion();
    expect(first.linkPose.mock.calls).toEqual([["L", "camera/l/undistort"], ["R", "camera/r/undistort"]]);
    const [left, right] = first.linkPose.mock.results.map(r => r.value);
    unlinkLeft();
    unlinkLeft();
    expect(left).toHaveBeenCalledOnce();
    await node.unbindController();
    expect(right).toHaveBeenCalledOnce();
    node.bindController(makeFakeDevice() as never);
    expect(motion().linkPose).toHaveBeenCalledExactlyOnceWith("R", "camera/r/undistort");
    const relinked = motion().linkPose.mock.results[0]!.value;
    await node.releaseOwner("app");
    expect(relinked).toHaveBeenCalledOnce();
    expect(() => lease.linkPose("L", "camera/l/undistort")).toThrow(/released/);
  });
});

describe("MotionNode actuation", () => {
  it("a command energizes the drivers and the last lease out disables them", async () => {
    const lease = node.acquire("app");
    lease.follow("both", { volts: VOLTS });
    await settle();
    expect(device.enable).toHaveBeenCalledOnce();
    expect(device.enabled).toBe(true);
    await lease.release();
    expect(device.disable).toHaveBeenCalledOnce();
    expect(device.enabled).toBe(false);
  });

  it("disarms when the lease is released while ENABLE is in flight", async () => {
    device.holdEnable();
    const lease = node.acquire("app");
    lease.follow("L", { volts: VOLTS });
    await settle();
    const released = lease.release();
    device.enables[0]!.resolve();
    await released;
    expect(device.disable).toHaveBeenCalled();
    expect(device.enabled).toBe(false);
  });

  it("an operator disable halts every program and stays latched", async () => {
    const lease = node.acquire("app");
    const faults: LeaseFault[] = [];
    lease.onFault(f => faults.push(f));
    lease.follow("L", { volts: VOLTS });
    await settle();
    await node.operator(false);
    expect(motion().halt).toHaveBeenCalled();
    expect(faults).toEqual([{ source: "actuation", kind: "halted", detail: expect.any(String) }]);
    expect(device.enabled).toBe(false);
    lease.expose({ cameras: ["L"], pulseUs: 100 });
    await settle();
    expect(device.enable).toHaveBeenCalledOnce();
    expect(faults).toContainEqual(expect.objectContaining({ source: "actuation", kind: "refused" }));
    await node.operator(true);
    expect(device.enable).toHaveBeenCalledTimes(2);
    await lease.release();
  });

  it("an autonomous disarm halts and latches the operator off", async () => {
    const lease = node.acquire("app");
    lease.follow("L", { volts: VOLTS });
    await settle();
    await node.disarmed(device as never);
    expect(motion().halt).toHaveBeenCalled();
    expect(node.actuationPermitted).toBe(false);
    await lease.release();
  });

  it("ignores a disarm from a controller that is no longer bound", async () => {
    const other = makeFakeDevice();
    await node.disarmed(other as never);
    expect(motion().halt).not.toHaveBeenCalled();
    expect(node.actuationPermitted).toBe(true);
  });

  it("unbind disables before the motion stream closes and tells the leases", async () => {
    const lease = node.acquire("app");
    const faults: LeaseFault[] = [];
    lease.onFault(f => faults.push(f));
    lease.follow("L", { volts: VOLTS });
    await settle();
    const order: string[] = [];
    device.disable.mockImplementationOnce(async () => {
      order.push("disable");
      device.enabled = false;
    });
    motion().close.mockImplementationOnce(() => order.push("close"));
    expect(await node.unbindController()).toBe(true);
    expect(order).toEqual(["disable", "close"]);
    expect(faults).toContainEqual({ source: "actuation", kind: "closed", detail: expect.any(String) });
    await lease.release();
  });

  it("quiesce disables, closes the stream and refuses later enables", async () => {
    const lease = node.acquire("app");
    lease.follow("L", { volts: VOLTS });
    await settle();
    expect(await node.quiesce()).toBe(true);
    expect(device.enabled).toBe(false);
    expect(motion().close).toHaveBeenCalledOnce();
    await lease.release();
    await expect(node.acquire("late").energize()).rejects.toThrow(/disabled/);
  });

  it("quiesce reports an unacknowledged disable", async () => {
    const lease = node.acquire("app");
    lease.follow("L", { volts: VOLTS });
    await settle();
    device.failDisable(2);
    expect(await node.quiesce()).toBe(false);
    expect(reports.some(r => /disable failed/.test(r))).toBe(true);
    await lease.release().catch(() => {});
  });

  it("an unplug while energized leaves quiesce unconfirmed", async () => {
    const lease = node.acquire("app");
    lease.follow("L", { volts: VOLTS });
    await settle();
    device.connected = false;
    expect(await node.unbindController()).toBe(false);
    expect(await node.quiesce()).toBe(false);
    await lease.release();
  });

  it("orchestrator quiesce disables, closes the stream and closes the device", async () => {
    const lease = node.acquire("app");
    lease.follow("L", { volts: VOLTS });
    await settle();
    const close = vi.fn();
    setActiveController({ close } as never);
    expect(await quiesceController(node)).toBe(true);
    expect(device.enabled).toBe(false);
    expect(motion().close).toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  });
});

describe("deferred calibration writes on quiesce", () => {
  const RIG: RecordInput = { kind: "rig", subject: "rig", id: "ab".repeat(16), cameraSerial: 0, payload: rigPayload({ baseline_mm: 120 }) };

  it("writes them after the disable and before the device closes", async () => {
    const fake = makeStoreDevice();
    fake.seed(encodeRecord({ kind: "binding", subject: "rig", id: "cd".repeat(16), cameraSerial: 0, payload: { serials: [1, 2, 3], revision: 1, reassigned: 0, records: Array(8).fill(null) } }));
    const store = new ControllerStore(
      { device: fake.device as never, serialNumber: "1", connected: true, get enabled() { return device.enabled; } },
      { hostCopy: { load: async () => ({}), save: async () => {}, loadLastBinding: async () => null, saveLastBinding: async () => {}, saveLastSeen: async () => {}, loadPending: async () => null, savePending: async () => {} }, now: fake.clock.now, sleep: fake.clock.sleep },
    );
    setActiveControllerStore(store);
    const lease = node.acquire("app");
    lease.follow("L", { volts: VOLTS });
    await settle();
    expect(device.enabled).toBe(true);
    expect(await store.saveOrDefer([RIG])).toBe("pending");
    const order: string[] = [];
    const commit = fake.device.store;
    fake.device.store = async (op: string, body?: Uint8Array) => {
      if (op === "commit") order.push(device.enabled ? "commit while enabled" : "commit");
      return commit(op, body);
    };
    setActiveController({ close: () => order.push("close") } as never);
    expect(await quiesceController(node)).toBe(true);
    expect(order).toEqual(["commit", "commit", "close"]);
    expect(store.pending).toBe(0);
    await lease.release().catch(() => {});
  });
});

describe("MotionNode refusals and records", () => {
  it("surfaces a planner refusal from rest as a rejection", async () => {
    const lease = node.acquire("app");
    motion().scan.mockImplementationOnce(() => {
      throw Object.assign(new Error("Range"), { code: "Range" });
    });
    await expect(lease.scan("L", { shape: { kind: "ring", periodUs: 10_000, ampRad: 1 } }))
      .rejects.toThrow(expect.objectContaining({ code: "Range" }));
  });

  it("a refused target never energizes the drivers and keeps the lease usable", async () => {
    const lease = node.acquire("app");
    motion().follow.mockImplementationOnce(() => {
      throw Object.assign(new Error("follow refused: Range (L)"), { code: "Range", lane: "L" });
    });
    expect(() => lease.follow("L", { volts: { x: 500, y: 0 } })).toThrow(expect.objectContaining({ code: "Range" }));
    await settle();
    expect(device.enable).not.toHaveBeenCalled();
    lease.follow("L", { volts: VOLTS });
    await settle();
    expect(device.enable).toHaveBeenCalledOnce();
    await lease.release();
    expect(device.enabled).toBe(false);
  });

  it("says how far short each eye is flown now, none for one that stands", async () => {
    const lease = node.acquire("app"), none = { x: 0, y: 0 };
    lease.follow("both", { volts: { x: 200, y: 0 } });
    motion().shortfall.mockReturnValue({ L: { x: 30, y: 0 }, R: { x: 31, y: 0 } });
    expect(lease.shortfall).toEqual({ L: { x: 30, y: 0 }, R: { x: 31, y: 0 } });
    motion().shortfall.mockReturnValue({ L: { x: 30.5, y: 0 }, R: { x: 31, y: 0 } });
    expect(lease.shortfall.L).toEqual({ x: 30.5, y: 0 });
    await node.operator(false);
    expect(lease.shortfall).toEqual({ L: none, R: none });
  });

  it("tells the shortfall when a command, a grant, a calibration, a halt, a stop of the planner's own or the release changes it", async () => {
    const lease = node.acquire("app"), told: number[] = [];
    let native = 0;
    motion().shortfall.mockImplementation(() => ({ L: { x: native, y: 0 }, R: { x: 0, y: 0 } }));
    lease.onShortfall(({ L }) => told.push(L.x));
    const at = (x: number, event: () => void) => { native = x; event(); };
    at(3, () => lease.follow("L", { volts: { x: 200, y: 0 } }));
    lease.follow("L", { volts: { x: 200, y: 0 } });
    at(4, () => device.grantProfile({ profile: "lifted", grant: "granted" }));
    at(5, () => lease.setCalibration(STEERED));
    at(0, () => lease.halt("L"));
    at(6, () => lease.judge());
    at(0, () => motion().emitFault(plannerFault({ lane: null, kind: "hostStale" })));
    expect(told).toEqual([3, 4, 5, 0, 6, 0]);
    lease.wake("both");
    at(6, () => lease.judge());
    await node.operator(false);
    expect(told.at(-1)).toBe(0);
    lease.wake("both");
    await node.operator(true);
    lease.wake("both");
    at(7, () => lease.follow("L", { volts: { x: 200, y: 0 } }));
    await lease.release();
    expect(told.slice(-2)).toEqual([7, 0]);
  });

  it("reports each lane's limits from the probe", () => {
    const lease = node.acquire("app");
    const limits = (rangeVolts: number) => ({ limits: { rangeVolts, slewVoltsPerMs: 8 } });
    motion().probe.mockReturnValue({ loop: {}, lanes: [limits(5), limits(170)] } as never);
    expect(lease.limits()).toEqual({ L: { rangeVolts: 5, slewVoltsPerMs: 8 }, R: { rangeVolts: 170, slewVoltsPerMs: 8 } });
  });

  it("forwards planner faults on the lease's lanes and lane-free faults", () => {
    const left = node.acquire("a", { eyes: "L" });
    const right = node.acquire("b", { eyes: "R" });
    const seenL: LeaseFault[] = [];
    const seenR: LeaseFault[] = [];
    left.onFault(f => seenL.push(f));
    right.onFault(f => seenR.push(f));
    motion().emitFault(plannerFault({ lane: "R", detail: "Slew" }));
    motion().emitFault(plannerFault({ lane: null, kind: "hostStale" }));
    expect(seenL.map(f => f.kind)).toEqual(["hostStale"]);
    expect(seenR.map(f => f.kind)).toEqual(["plan", "hostStale"]);
  });

  it("remembers the last planner fault by its PlannerFault name or kind", () => {
    expect(node.lastPlannerFault).toBeNull();
    motion().emitFault(plannerFault({ lane: "R", detail: "Slew" }));
    expect(node.lastPlannerFault).toBe("Slew");
    motion().emitFault(plannerFault({ source: "controller", lane: "L", kind: "refused", detail: "Join: check" }));
    expect(node.lastPlannerFault).toBe("Join: check");
    motion().emitFault(plannerFault({ source: "controller", lane: "L", kind: "underrun" }));
    expect(node.lastPlannerFault).toBe("Join: check");
    motion().emitFault(plannerFault({ lane: null, kind: "hostStale", detail: "" }));
    expect(node.lastPlannerFault).toBe("hostStale");
    motion().emitFault(plannerFault({ lane: null, kind: "clockSettling", detail: "" }));
    expect(node.lastPlannerFault).toBe("hostStale"); // the probe says it while it lasts
  });

  it("passes camera readouts through, keeps them across a reconnect and clears them with the last lease", async () => {
    const lease = node.acquire("a");
    lease.setReadout({ L: 900, R: 1100 });
    lease.setReadout({ C: 300 });
    expect(motion().setReadout).toHaveBeenLastCalledWith({ L: 900, R: 1100, C: 300 });
    node.bindController(makeFakeDevice() as never);
    expect(motion().setReadout).toHaveBeenLastCalledWith({ L: 900, R: 1100, C: 300 });
    await lease.release();
    expect(motion().setReadout).toHaveBeenLastCalledWith({ C: 0, L: 0, R: 0 });
  });

  it("tells of the calibrations it applied and applies", () => {
    const lease = node.acquire("a");
    lease.setCalibration(STEERED);
    lease.setCalibration({ ...STEERED, id: "next" });
    const ids: (string | undefined)[] = [];
    const stop = node.onCalibration(({ id }) => ids.push(id));
    lease.setCalibration({ ...STEERED, id: "last" });
    stop();
    lease.setCalibration({ ...STEERED, id: "unheard" });
    expect(ids).toEqual(["steered", "next", "last"]);
  });

  it("routes exposure records to the leases they touch and to every node listener", () => {
    const left = node.acquire("a", { eyes: "L" });
    const right = node.acquire("b", { eyes: "R" });
    const all: number[] = [];
    const seenL: number[] = [];
    const seenR: number[] = [];
    node.onExposure(r => all.push(r.id));
    left.onExposure(r => seenL.push(r.id));
    right.onExposure(r => seenR.push(r.id));
    const request = left.expose({ cameras: ["C"], pulseUs: 100 });
    motion().emitExposure(exposureRecord({ id: 1, cameras: ["L"] }));
    motion().emitExposure(exposureRecord({ id: 2, cameras: ["R"] }));
    motion().emitExposure(exposureRecord({ id: 3, cameras: ["C"], requestId: request }));
    expect(all).toEqual([1, 2, 3]);
    expect(seenL).toEqual([1, 3]);
    expect(seenR).toEqual([2]);
  });

  it("caches the probe so concurrent readers share its maxima", () => {
    motion().probe.mockReturnValue({ loop: {} } as never);
    node.probe(1000);
    node.probe(1100);
    expect(motion().probe).toHaveBeenCalledOnce();
    node.probe(1300);
    expect(motion().probe).toHaveBeenCalledTimes(2);
  });

  it("gives each named reader the maxima since its own previous read", () => {
    const raw = (maxUs: number, maxLoopGapUs: number) => ({ loop: {}, planning: { maxUs, prepareMaxUs: 0, trialMaxUs: 0, leadUs: 1 },
      controller: { maxLoopGapUs, tickJitterUs: 0, maxLateWriteUs: 0, envelopePeak: [0, 0] } });
    motion().probe.mockReturnValueOnce(raw(1, 1) as never);
    expect(node.probeFor("tour", 1000)?.planning.maxUs).toBe(1);
    motion().probe.mockReturnValueOnce(raw(900, 40) as never);
    node.probe(2000);
    motion().probe.mockReturnValueOnce(raw(0, 0) as never);
    const tour = node.probeFor("tour", 3000)!;
    expect(tour.planning.maxUs).toBe(900);
    expect(tour.controller.maxLoopGapUs).toBe(40);
    expect(node.probeFor("tour", 3100)?.planning.maxUs).toBe(0);
  });
});

describe("lease release under a throwing teardown", () => {
  it("cancels the lease's repeating exposures while another owner keeps driving", async () => {
    const left = node.acquire("a", { eyes: "L" });
    const right = node.acquire("b", { eyes: "R" });
    const id = left.expose({ cameras: ["L"], pulseUs: 100, everyUs: 10_000 });
    await left.release();
    expect(motion().cancelExposure).toHaveBeenCalledWith(id);
    expect(motion().hold).toHaveBeenCalledWith("L");
    await right.release();
  });

  it("ends the actuation lease when parking the eyes throws", async () => {
    const lease = node.acquire("app");
    lease.follow("both", { volts: VOLTS });
    await settle();
    motion().halt.mockImplementationOnce(() => {
      throw new Error("halt failed");
    });
    await lease.release();
    expect(node.owners()).toEqual({ L: null, R: null });
    expect(device.enabled).toBe(false);
    expect(reports).toContainEqual(expect.stringMatching(/park failed/));
  });

  it("releases a session's lease by owner when its teardown throws before releasing", async () => {
    setMotionNodeForTest(node);
    try {
      const contract = defineContract({ state: {}, telemetry: {}, frames: [] as const, commands: {} });
      const session = defineResourceSession("scoped-app", contract, () => ({
        activate(scope) {
          const lease = motionNode().acquire("scoped-app");
          lease.follow("both", { volts: VOLTS });
          const stopRecording = async () => {
            throw new Error("recording stop failed");
          };
          scope.defer(async () => {
            await stopRecording();
            await lease.release();
          });
        },
        commands: {},
      }));
      const [ep] = createEndpointPair();
      const ch = new Channel(ep);
      session.subscribe(ch);
      session.open();
      await settle();
      expect(device.enabled).toBe(true);
      expect(node.owners()).toEqual({ L: "scoped-app", R: "scoped-app" });
      session.releaseResources();
      await session.drained();
      expect(node.owners()).toEqual({ L: null, R: null });
      expect(device.disable).toHaveBeenCalled();
      expect(device.enabled).toBe(false);
    } finally {
      setMotionNodeForTest(null);
      node = new MotionNode({ open: () => makeFakeMotion() as unknown as Motion });
    }
  });
});
