// A triple's motion calibration on a lease: loaded once per controller, again
// after an invalidation, targets re-sent for a new calibration or a newly
// bound controller, and released on dispose.

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  bound: null as null | { connected: boolean },
  permitted: true,
  lease: null as unknown,
  /** The real node, in the tests of the halt rule. */
  node: null as unknown,
  active: null as unknown,
  loads: [] as Array<{ controller: unknown; invalidate: () => void; dispose: ReturnType<typeof vi.fn> }>,
  fail: false,
}));

vi.mock("@orchestrator/motion-node", async (original) => ({
  ...await original<object>(),
  motionNode: () => h.node ?? { bound: h.bound, actuationPermitted: h.permitted, acquire: () => h.lease },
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

import { statusView } from "@lib/motion-status";
import { defineContract } from "@lib/orchestrator/protocol";
import { OPERATOR, ServerSession } from "@orchestrator/runtime";
import { createLeaseStatus, followsFully, followWithRefusals, keepLeaseCalibrated, openMotionLease, type MotionSession, type MotionSessionOptions } from "@orchestrator/motion-session";

import { MotionNode } from "@orchestrator/motion-node";
import { createTrackFollow } from "@modules/disparity-scope/steering";
import { setGraph } from "@orchestrator/graph";
import { memoryGraph } from "./helpers/memory-graph";
import { makeFakeDevice, makeFakeMotion, plannerFault } from "./helpers/fake-device";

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
  h.node = null;
  const c = { connected: true };
  h.bound = c;
  h.active = c;
});

it("a target a measurement needs is reached by both eyes or not at all", () => {
  const shortfall = { L: { x: 0, y: 0 }, R: { x: 0, y: 0 } }, target = { volts: { x: 1, y: 2 } };
  const follow = vi.fn(() => true), held = { follow, lease: { shortfall } } as unknown as MotionSession;
  expect(followsFully(held, target)).toBe(true);
  expect(follow.mock.calls).toEqual([["both", target]]);
  shortfall.R.y = -0.5;
  expect(followsFully(held, target)).toBe(false);
  shortfall.R.y = 0;
  follow.mockReturnValue(false);
  expect(followsFully(held, target)).toBe(false);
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
    const lease = { moving: () => ["L"], follow: vi.fn(() => { if (refuse) throw Object.assign(new Error("out"), { code: "Range" }); return ["L"]; }) };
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
    halted: true, moving: () => [], setCalibration() {}, linkPose: (eye: string) => () => undone.push(`pose ${eye}`),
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

describe("the halt rule of a motion session", () => {
  const [l, r] = [{ x: 1, y: 0 }, { x: 2, y: 0 }], target = { volts: l }, PAIR = { volts: [l, r] as [typeof l, typeof r] };
  type Options = Partial<MotionSessionOptions>;
  const STALLED = "Stopped: the app stalled.";

  /** A session on the real node; `aim` sends the pair, as an app does. */
  async function opened(options: Options = {}) {
    setGraph(memoryGraph());
    const motions: ReturnType<typeof makeFakeMotion>[] = [];
    const node = new MotionNode({ open: () => { const m = makeFakeMotion(); motions.push(m); return m as never; } });
    h.node = node;
    let device = makeFakeDevice();
    const connect = () => { device = makeFakeDevice(); node.bindController(device as never); h.active = device; };
    connect();
    const status = createLeaseStatus("test", () => {});
    let session!: MotionSession;
    const aim = vi.fn((_eyes: readonly ("L" | "R")[]) => void session?.follow("both", PAIR));
    const open = async () => {
      session = openMotionLease({ owner: "test", triple: {} as never, aim, showHalt: status.halted, ...options });
      await settle();
    };
    await open();
    const eyes = (list: readonly string[]) => list.join("");
    return {
      node, status, aim, open,
      get session() { return session; },
      stands: () => eyes((["L", "R"] as const).filter((eye) => !session.lease.moving(eye).length)),
      /** What reached the stream since the last look: "both" or an eye. */
      sent: () => { const calls = motions.flatMap((m) => m.follow.mock.calls.splice(0) as unknown as [string][]).map(([eye]) => eye); return eyes(calls); },
      linked: () => eyes(motions.flatMap((m) => m.linkSetpoint.mock.calls.splice(0)).map(([eye]) => eye)),
      stale: () => motions.at(-1)!.emitFault(plannerFault({ lane: null, kind: "hostStale", detail: "host unresponsive" })),
      off: () => node.operator(false), on: () => node.operator(true),
      disarm: () => node.disarmed(device as never),
      unplug: async () => { h.active = null; await node.unbindController(); },
      connect,
      recalibrate: async () => {
        const loads = h.loads.length;
        h.loads.at(-1)!.invalidate();
        await vi.waitFor(() => expect(h.loads.length).toBe(loads + 1));
        await vi.waitFor(() => expect(session.aimable).toBe(true));
        await settle();
      },
    };
  }
  type Opened = Awaited<ReturnType<typeof opened>>;

  const app = (session: MotionSession) => {
    const s = new ServerSession("app", defineContract({ state: { verge: 0 }, telemetry: {}, frames: [] as const, commands: {} }));
    s.onAdmit((next) => { if (next.verge > 1) throw new Error("too near"); return next; });
    s.onState(() => session.steerable());
    return s;
  };
  const events: Record<string, (t: Opened) => unknown> = {
    "output off": (t) => t.off(),
    disarm: (t) => t.disarm(),
    "lost link": (t) => t.unplug(),
    "a stop of the planner's own": (t) => t.stale(),
    acquire: async (t) => { await t.session.release(); await t.open(); },
    "steerable L": (t) => t.session.steerable("L"),
    "steerable R": (t) => t.session.steerable("R"),
    "steerable both": (t) => t.session.steerable(),
    "follow both": (t) => t.session.follow("both", PAIR),
    "re-send after a calibration": (t) => t.recalibrate(),
    "a refused write": (t) => expect(() => app(t.session).write(OPERATOR, { verge: 2 })).toThrow("too near"),
    "a write that is taken": (t) => app(t.session).write(OPERATOR, { verge: 1 }),
  };
  const STATES = ["", "L", "R", "LR"] as const;
  // By who stood: nobody, L, R, both. "who stands after / what is sent".
  it.each([
    ["output off",                  "LR/", "LR/",     "LR/",     "LR/"],
    ["disarm",                      "LR/", "LR/",     "LR/",     "LR/"],
    ["lost link",                   "LR/", "LR/",     "LR/",     "LR/"],
    ["a stop of the planner's own", "LR/", "LR/",     "LR/",     "LR/"],
    ["acquire",                     "/both", "/both", "/both",   "/both"],
    ["steerable L",                 "/",   "/both",   "R/",      "R/L"],
    ["steerable R",                 "/",   "L/",      "/both",   "L/R"],
    ["steerable both",              "/",   "/both",   "/both",   "/both"],
    ["follow both",                 "/both", "L/R",   "R/L",     "LR/"],
    ["re-send after a calibration", "/both", "L/R",   "R/L",     "LR/"],
    ["a refused write",             "/",   "L/",      "R/",      "LR/"],
    ["a write that is taken",       "/",   "/both",   "/both",   "/both"],
  ])("%s", async (event, ...expected) => {
    for (const [i, state] of STATES.entries()) {
      const t = await opened();
      await t.off();
      await t.on();
      for (const eye of ["L", "R"] as const) if (!state.includes(eye)) t.session.steerable(eye);
      expect(t.stands()).toBe(state);
      t.sent();
      await events[event]!(t);
      expect(`${state || "none"}: ${t.stands()}/${t.sent()}`).toBe(`${state || "none"}: ${expected[i]}`);
      await t.session.release();
    }
  }, 20_000);

  it("no command wakes an eye while the output is off or the controller gone, nor does its return", async () => {
    const t = await opened();
    await t.off();
    t.sent();
    expect([t.session.steerable(), t.session.steerable("L"), t.stands()]).toEqual([false, false, "LR"]);
    await t.on();
    await t.unplug();
    expect([t.session.steerable(), t.stands()]).toEqual([false, "LR"]);
    t.connect();
    await vi.waitFor(() => expect(t.session.aimable).toBe(true));
    expect([t.stands(), t.sent()]).toEqual(["LR", ""]);
    expect([t.session.steerable(), t.stands(), t.sent()]).toEqual([true, "", "both"]);
    await t.session.release();
  });

  it("a native source aims an eye again only once a command named that eye", async () => {
    const t = await opened();
    for (const eye of ["L", "R"] as const) t.session.drive(eye, `servo/${eye}`);
    expect(t.linked()).toBe("LR");
    await t.off();
    await t.on();
    t.session.steerable("L");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(t.linked()).toBe("L");
    t.session.steerable("R");
    expect(t.linked()).toBe("R");
    await t.session.release();
  });

  it("a stop of the planner's own ends the servos, and only a command links them again", async () => {
    const shown: (string | null)[] = [], halted = vi.fn();
    const t = await opened({ halted, stands: (status) => void shown.push(status && statusView(status).title) });
    for (const eye of ["L", "R"] as const) t.session.drive(eye, `servo/${eye}`);
    expect([t.linked(), t.sent()]).toEqual(["LR", "both"]);
    t.stale();
    expect([t.session.halted, halted.mock.calls, shown.at(-1)]).toEqual([true, [[true]], STALLED]);
    expect(t.status.current()).toMatchObject({ state: "fault", text: "halted", title: STALLED });
    await t.recalibrate();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect([t.linked(), t.sent()]).toEqual(["", ""]);
    t.session.steerable("L");
    expect([t.linked(), t.stands(), shown.at(-1)]).toEqual(["L", "R", null]);
    expect(t.status.current()).toBeNull();
    await t.session.release();
  });

  it("the drivers going off take the place of a stop of the planner's own, not the other way round", async () => {
    let stands: string | null = null;
    const t = await opened({ stands: (status) => void (stands = status && statusView(status).title) });
    t.stale();
    await t.off();
    await vi.waitFor(() => expect([stands, t.status.current()?.kind]).toEqual(["Mirror output is off", "halted"]));
    await t.on();
    t.stale();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect([stands, t.status.current()]).toEqual(["Waiting since the output went off", null]);
    await t.session.release();
  });

  it.each([
    ["a command wakes", "command", "/both"],
    ["a calibration's own aim leaves", "start", "LR/"],
  ] as const)("%s eyes that stood before the first target was ever sent", async (_, verb, after) => {
    let tracks: ReturnType<typeof createTrackFollow> | undefined;
    const t = await opened({ aim: () => tracks?.start() });
    await t.session.release();
    await t.off();
    tracks = createTrackFollow({
      halted: () => t.session.halted, steerable: () => t.session.steerable(), follow: () => t.session.follow("both", PAIR), energized: () => null,
    });
    await t.open();
    await vi.waitFor(() => expect(t.session.aimable).toBe(true));
    await t.on();
    expect(`${t.stands()}/${t.sent()}`).toBe("LR/");
    tracks[verb]();
    expect(`${t.stands()}/${t.sent()}`).toBe(after);
    await t.session.release();
  });

  it("a woken eye gets its target, and `aim` is told which eyes woke", async () => {
    const t = await opened();
    await t.off();
    await t.on();
    t.aim.mockClear();
    t.session.steerable("R");
    t.session.steerable("R");
    t.session.steerable("L");
    expect(t.aim.mock.calls).toEqual([[["R"]], [["L"]]]);
    await t.session.release();
  });

  it("the output's status ends when it is on again, while the mirrors still stand", async () => {
    const t = await opened();
    await t.off();
    expect(t.session.follow("L", target)).toBe(false);
    expect(t.status.current()).toMatchObject({ kind: "halted", state: "fault" });
    await t.on();
    await vi.waitFor(() => expect(t.status.current()).toBeNull());
    expect(t.session.halted).toBe(true);
    await t.session.release();
  });

  it.each(["halted", "closed"])("an app that follows by itself says why its mirrors stand until a command (%s)", async (kind) => {
    const status = createLeaseStatus("test", () => {});
    const t = await opened({ stands: status.set });
    await (kind === "halted" ? t.off() : t.unplug());
    await vi.waitFor(() => expect(status.current()?.kind).toBe("halted"));
    expect(status.current()?.title).toBe(kind === "halted" ? "Mirror output is off" : "Mirror output is off · The controller disconnected");
    await (kind === "halted" ? t.on() : t.connect());
    await vi.waitFor(() => expect(status.current()?.kind).toBe("waiting"));
    expect(status.current()?.title).toBe(kind === "halted" ? "Waiting since the output went off" : "Waiting since the controller disconnected");
    await vi.waitFor(() => expect(t.session.steerable()).toBe(true));
    expect(status.current()).toBeNull();
    await t.session.release();
  });

  it("keeps halted over accepted calls and other faults", async () => {
    let now = 0;
    const status = createLeaseStatus("test", () => {}, () => now);
    status.halted({ kind: "halted" });
    now = 10_000;
    status.run("Track", () => {});
    status.fault({ source: "actuation", kind: "refused", detail: "off" });
    expect(status.current()?.kind).toBe("halted");
    status.halted(null);
    expect(status.current()).toBeNull();
  });
});
