// A triple's motion calibration on a lease: loaded once per controller, again
// after an invalidation, targets re-sent for a new calibration or a newly
// bound controller, and released on dispose.

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  bound: null as null | { connected: boolean },
  permitted: true,
  lease: null as unknown,
  active: null as unknown,
  loads: [] as Array<{ controller: unknown; invalidate: () => void; dispose: ReturnType<typeof vi.fn> }>,
  fail: false,
}));

vi.mock("@orchestrator/motion-node", () => ({
  motionNode: () => ({ bound: h.bound, actuationPermitted: h.permitted, acquire: () => h.lease }),
}));
vi.mock("@orchestrator/controller", () => ({ activeController: () => h.active }));
vi.mock("@orchestrator/diagnostics", () => ({ report: () => {} }));
vi.mock("@orchestrator/calibration", () => ({
  loadMotionCalibration: async (_triple: unknown, controller: unknown, invalidate: () => void) => {
    if (h.fail) throw new Error("no fit");
    const dispose = vi.fn();
    h.loads.push({ controller, invalidate, dispose });
    return { calibration: { id: `cal${h.loads.length}` }, dispose };
  },
}));

import { defineContract } from "@lib/orchestrator/protocol";
import { OPERATOR, ServerSession } from "@orchestrator/runtime";
import { createLeaseStatus, followWithRefusals, keepLeaseCalibrated, openMotionLease, type MotionSession } from "@orchestrator/motion-session";

const settle = () => new Promise((r) => setTimeout(r, 0));

function setup() {
  const lease = { setCalibration: vi.fn() };
  const aim = vi.fn();
  const cal = keepLeaseCalibrated({ owner: "test", lease: lease as never, triple: {} as never, aim });
  return { lease, aim, cal };
}

beforeEach(() => {
  h.loads.length = 0;
  h.fail = false;
  h.permitted = true;
  const c = { connected: true };
  h.bound = c;
  h.active = c;
});

describe("keepLeaseCalibrated", () => {
  it("loads once per controller and aims when it lands", async () => {
    const { lease, aim, cal } = setup();
    expect(cal.ready).toBe(false);
    cal.refresh();
    cal.refresh();
    await settle();
    expect(h.loads).toHaveLength(1);
    expect(lease.setCalibration).toHaveBeenCalledWith({ id: "cal1" });
    expect(cal.ready).toBe(true);
    expect(aim).toHaveBeenCalledOnce();
    cal.refresh();
    expect(aim).toHaveBeenCalledOnce();
  });

  it("reloads for a reconnected controller and aims at it", async () => {
    const { aim, cal } = setup();
    cal.refresh();
    await settle();
    const next = { connected: true };
    h.bound = next;
    h.active = next;
    cal.refresh();
    await settle();
    expect(h.loads.map((l) => l.controller)).toEqual([expect.anything(), next]);
    expect(h.loads[0]!.dispose).toHaveBeenCalled();
    expect(aim).toHaveBeenCalledTimes(2);
  });

  it("waits for a connected controller before aiming", async () => {
    const { aim, cal } = setup();
    h.bound = { connected: false };
    cal.refresh();
    await settle();
    expect(aim).not.toHaveBeenCalled();
    h.bound = h.active as { connected: boolean };
    cal.refresh();
    expect(aim).toHaveBeenCalledOnce();
  });

  it("reloads after an invalidation and re-sends the targets", async () => {
    const { aim, cal } = setup();
    cal.refresh();
    await settle();
    h.loads[0]!.invalidate();
    cal.refresh();
    await settle();
    expect(h.loads).toHaveLength(2);
    expect(aim).toHaveBeenCalledTimes(2);
  });

  it("stays unready after a failed load until the controller changes", async () => {
    h.fail = true;
    const { cal } = setup();
    cal.refresh();
    await settle();
    h.fail = false;
    cal.refresh();
    await settle();
    expect(cal.ready).toBe(false);
    expect(h.loads).toHaveLength(0);
  });

  it("applies the session's adjustment to each load", async () => {
    const lease = { setCalibration: vi.fn() };
    const cal = keepLeaseCalibrated({
      owner: "test",
      lease: lease as never,
      triple: {} as never,
      aim: () => {},
      adjust: (c) => ({ ...c, id: `${c.id}+` }),
    });
    cal.refresh();
    await settle();
    expect(lease.setCalibration).toHaveBeenCalledWith({ id: "cal1+" });
  });

  it("drops a load that lands after dispose", async () => {
    const { lease, cal } = setup();
    cal.refresh();
    cal.dispose();
    await settle();
    expect(lease.setCalibration).not.toHaveBeenCalled();
    expect(h.loads[0]!.dispose).toHaveBeenCalled();
    expect(cal.ready).toBe(false);
  });
});

describe("followWithRefusals", () => {
  it("publishes a refused eye once and clears it on the next accepted follow", () => {
    const published: unknown[] = [];
    const follower = followWithRefusals("test", (refused) => published.push(refused));
    let refuse = true;
    const lease = { follow: vi.fn(() => { if (refuse) throw Object.assign(new Error("out"), { code: "Range" }); }) };
    expect(follower.follow(lease as never, "L", { volts: { x: 0, y: 0 } })).toBe(false);
    expect(follower.follow(lease as never, "L", { volts: { x: 0, y: 0 } })).toBe(false);
    refuse = false;
    expect(follower.follow(lease as never, "L", { volts: { x: 0, y: 0 } })).toBe(true);
    expect(published).toEqual([{ L: { fault: "Range", detail: null }, R: null }, { L: null, R: null }]);
  });
});

it("a lease whose first callback throws lets go of all it took", async () => {
  vi.useFakeTimers();
  const undone: string[] = [];
  h.permitted = false;
  h.lease = {
    setCalibration() {}, follow() {}, linkPose: (eye: string) => () => undone.push(`pose ${eye}`),
    onFault: () => () => undone.push("fault"), release: async () => void undone.push("lease"),
  };
  expect(() => openMotionLease({ owner: "test", triple: {} as never, aim() {}, poseLinks: { L: "l", R: "r" },
    halted() { throw new Error("no window"); } })).toThrow("no window");
  expect(vi.getTimerCount()).toBe(0);
  expect(undone).toEqual(["fault", "pose R", "pose L", "lease"]);
  vi.useRealTimers();
  await settle();
  expect(h.loads.every(({ dispose }) => dispose.mock.calls.length === 1)).toBe(true);
});

describe("openMotionLease with the output off", () => {
  async function opened(status = createLeaseStatus("test", () => {})) {
    let fault: (f: unknown) => void = () => {};
    const lease = {
      setCalibration: vi.fn(), follow: vi.fn(), release: async () => {},
      onFault: (cb: typeof fault) => { fault = cb; return () => {}; },
    };
    h.lease = lease;
    const aim = vi.fn();
    const session = openMotionLease({ owner: "test", triple: {} as never, aim, outputOff: status.halted });
    await settle();
    return { lease, aim, session, status, halt: () => { h.permitted = false; fault({ source: "actuation", kind: "halted", detail: "off" }); } };
  }
  const target = { volts: { x: 1, y: 0 } };

  it("sends nothing while off; the first follow after it returns re-sends every target", async () => {
    const { lease, aim, session, status, halt } = await opened();
    expect(session.follow("L", target)).toBe(true);
    halt();
    lease.follow.mockClear();
    aim.mockClear();
    expect(session.follow("L", target)).toBe(false);
    expect(session.halted).toBe(true);
    expect(status.current()).toMatchObject({ kind: "halted", state: "fault" });
    h.permitted = true;
    await vi.waitFor(() => expect(status.current()).toBeNull());
    expect(session.halted).toBe(true);
    expect(aim).not.toHaveBeenCalled();
    expect(session.follow("L", target)).toBe(true);
    expect(aim).toHaveBeenCalledOnce();
    expect(lease.follow).toHaveBeenCalledOnce();
    await session.release();
  });

  it("after a halt an eye no command named stays at rest, also when the calibration is sent again", async () => {
    const { lease, aim, session, halt } = await opened();
    aim.mockImplementation(() => { for (const eye of ["L", "R"] as const) session.follow(eye, target); });
    halt();
    h.permitted = true;
    lease.follow.mockClear();
    const eyes = () => new Set(lease.follow.mock.calls.map(([eye]) => eye));
    expect(session.follow("L", target)).toBe(true);
    expect(eyes()).toEqual(new Set(["L"]));
    const loads = h.loads.length;
    h.loads.at(-1)!.invalidate();
    await vi.waitFor(() => expect(h.loads.length).toBe(loads + 1));
    await vi.waitFor(() => expect(session.aimable).toBe(true));
    expect(eyes()).toEqual(new Set(["L"]));
    expect(session.follow("R", target)).toBe(true);
    expect(eyes()).toEqual(new Set(["L", "R"]));
    await session.release();
  });

  it("a pair's target reaches only the eye a command named, until one names the other", async () => {
    const { lease, aim, session, halt } = await opened();
    const [l, r] = [{ x: 1, y: 0 }, { x: 2, y: 0 }];
    const pair = () => session.follow("both", { volts: [l, r] }, false);
    aim.mockImplementation(pair);
    halt();
    h.permitted = true;
    lease.follow.mockClear();
    expect(session.steerable("L")).toBe(true);
    pair();
    expect(lease.follow.mock.calls).toEqual([["L", { volts: l }], ["L", { volts: l }]]);
    lease.follow.mockClear();
    session.steerable();
    pair();
    expect(lease.follow.mock.calls).toEqual([["R", { volts: r }], ["both", { volts: [l, r] }]]);

    // A direction is for both eyes: nothing of it goes to one alone.
    const direction = { angles: { x: 0.1, y: 0 }, distanceMm: 900 };
    aim.mockImplementation(() => session.follow("both", direction, false));
    h.permitted = false;
    expect(session.steerable()).toBe(false);
    h.permitted = true;
    lease.follow.mockClear();
    session.steerable("L");
    expect(lease.follow).not.toHaveBeenCalled();
    session.steerable("R");
    expect(lease.follow.mock.calls).toEqual([["both", direction]]);
    await session.release();
  });

  it.each(["halted", "closed"])("an app that follows by itself waits for a command after the drivers went off (%s)", async (kind) => {
    const status = createLeaseStatus("test", () => {});
    let session: MotionSession | null = null, fault: (f: unknown) => void = () => {};
    const end = vi.fn(), aim = vi.fn(), drive = vi.fn(() => end);
    h.lease = { setCalibration: vi.fn(), follow: vi.fn(), drive, release: async () => {}, onFault: (cb: typeof fault) => { fault = cb; return () => {}; } };
    session = openMotionLease({ owner: "test", triple: {} as never, aim, stands: status.set });
    await settle();
    session.drive("L", "servo");
    expect(drive).toHaveBeenCalledOnce();
    aim.mockClear();
    if (kind === "halted") h.permitted = false;
    else h.bound = h.active = null;
    fault({ source: "actuation", kind, detail: "off" });
    await vi.waitFor(() => expect(status.current()?.kind).toBe("halted"));
    expect(session.steerable()).toBe(false);
    expect(status.current()?.title).toBe(kind === "halted" ? "Mirror output is off" : "Mirror output is off · The controller disconnected");
    if (kind === "halted") h.permitted = true;
    else h.bound = { connected: true }, h.active = h.bound;
    await vi.waitFor(() => expect(status.current()?.kind).toBe("waiting"));
    expect(status.current()?.title).toBe(kind === "halted" ? "Waiting since the output went off" : "Waiting since the controller disconnected");
    await new Promise(resolve => setTimeout(resolve, 100));
    expect([drive.mock.calls.length, end.mock.calls.length, aim.mock.calls.length]).toEqual([1, 1, 0]);
    expect(session.steerable()).toBe(true);
    expect(status.current()).toBeNull();
    expect([drive.mock.calls.length, aim.mock.calls.length]).toEqual([2, 1]);
    await session.release();
  });

  it("a refused write ends no halt; one that is taken does", async () => {
    const { session, halt } = await opened(), app = new ServerSession("app", defineContract({ state: { verge: 0 }, telemetry: {}, frames: [] as const, commands: {} }));
    halt();
    h.permitted = true;
    app.onAdmit((next) => { if (next.verge > 1) throw new Error("too near"); return next; });
    app.onState(() => session.steerable());
    expect(() => app.write(OPERATOR, { verge: 2 })).toThrow("too near");
    expect(session.halted).toBe(true);
    app.write(OPERATOR, { verge: 1 });
    expect(session.halted).toBe(false);
    await session.release();
  });

  it("opens halted when the output is already off", async () => {
    h.permitted = false;
    const { session, status } = await opened();
    expect(session.halted).toBe(true);
    expect(status.current()?.kind).toBe("halted");
    await session.release();
  });

  it("keeps halted over accepted calls and other faults", async () => {
    let now = 0;
    const status = createLeaseStatus("test", () => {}, () => now);
    status.halted(true);
    now = 10_000;
    status.run("Track", () => {});
    status.fault({ source: "actuation", kind: "refused", detail: "off" });
    expect(status.current()?.kind).toBe("halted");
    status.halted(false);
    expect(status.current()).toBeNull();
  });
});
