// A triple's motion calibration on a lease: loaded once per controller, again
// after an invalidation, targets re-sent for a new calibration or a newly
// bound controller, and released on dispose.

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  bound: null as null | { connected: boolean },
  active: null as unknown,
  loads: [] as Array<{ controller: unknown; invalidate: () => void; dispose: ReturnType<typeof vi.fn> }>,
  fail: false,
}));

vi.mock("@orchestrator/motion-node", () => ({ motionNode: () => ({ bound: h.bound }) }));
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

import { followWithRefusals, keepLeaseCalibrated } from "@orchestrator/motion-session";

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
