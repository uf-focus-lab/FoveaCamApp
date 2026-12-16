// Controller node routing of the protocol v2.2.0 trajectory surface
// (docs/spec/orchestration/controller.md#trajectory-ownership):
//   (1) openTrajectory requires a bound v2.2 controller; ONE open at a time.
//   (2) enable lifecycle — the trajectory holds an actuation lease like the
//       position inputs; the last lease out disables what the node enabled.
//   (3) position pushes are HELD while a trajectory runs (nothing sent or
//       recorded) and re-asserted (forced UPDATE) when the run ends.
//   (4) push routing — OK pushes reach mirror history; every push reaches the
//       handle's onFrame (non-OK also a rate-limited log).
//   (5) unbind → detached (onFrame stops), rebind reported, reupload manual.
//   (6) graph wiring + stats snapshot (lateness from t_trigger vs phase).
//   (7) independent per-eye lanes.
//
// No serial hardware / addon: fake controllers + fake trajectory handles; the
// host clock is pinned through `setHostClock`.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ControllerNode,
  RateLimitedLog,
  expectedTriggerNs,
  resetControllerNodeForTest,
  trajectoryNodeId,
} from "@orchestrator/controller-node";
import {
  buildTopology,
  resetTopologyStateForTest,
} from "@orchestrator/graph-topology";
import { mirrorHistory } from "@orchestrator/mirror-history";
import { setHostClock } from "@orchestrator/time-align";
import type {
  TrajectoryFrameOutcome,
  TrajectorySpec,
} from "@orchestrator/controller";

type Pos = { x: number; y: number };
type Pair = { left: Pos; right: Pos };
const P = (x: number, y: number): Pos => ({ x, y });
const PAIR = (l: Pos, r: Pos): Pair => ({ left: l, right: r });
const ORIGIN = PAIR(P(0, 0), P(0, 0));
const tick = () => new Promise<void>((r) => setTimeout(r, 0));

// Pinned host clock (ns) — advanced explicitly.
let nowNs = 1_000_000_000n;
const advance = (ns: bigint) => {
  nowNs += ns;
};

const SPEC: TrajectorySpec = {
  periodUs: 10_000,
  samples: [
    { tOffsetUs: 0, left: P(0, 0), right: P(0, 0) },
    { tOffsetUs: 5_000, left: P(1, 1), right: P(-1, -1) },
  ],
  markers: [
    { tOffsetUs: 2_000, pulseUs: 500 },
    { tOffsetUs: 7_000, pulseUs: 500 },
  ],
};

// --- fakes -------------------------------------------------------------------

function makeTrajectoryHandle(id = 0) {
  const listeners = new Set<(f: TrajectoryFrameOutcome) => void>();
  return {
    id,
    start: vi.fn(async (_at?: bigint, _cycles?: number) => {}),
    stop: vi.fn(async () => {}),
    dispose: vi.fn(async () => {}),
    onFrame: vi.fn((cb: (f: TrajectoryFrameOutcome) => void) => {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    }),
    push(f: Partial<TrajectoryFrameOutcome>) {
      const full: TrajectoryFrameOutcome = {
        trajectoryId: id,
        marker: 0,
        cycle: 0,
        status: "OK",
        frameId: 1,
        tTrigger: 0n,
        tExposure: 0n,
        left: P(0, 0),
        right: P(0, 0),
        ...f,
      };
      for (const cb of [...listeners]) cb(full);
    },
    get listenerCount() {
      return listeners.size;
    },
  };
}

function makeController(
  opts: { v22?: boolean; v23?: boolean; enabled?: boolean; port?: string } = {},
) {
  const streams: Array<{
    id: number;
    update: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
  }> = [];
  const trajectories: Array<ReturnType<typeof makeTrajectoryHandle>> = [];
  const c = {
    port: opts.port ?? "/dev/v22",
    v2Capable: true,
    v22Capable: opts.v22 ?? true,
    v23Capable: opts.v23 ?? true,
    connected: true,
    enabled: opts.enabled ?? false,
    clockOffsetNs: 0n,
    enable: vi.fn(async () => {
      c.enabled = true;
    }),
    disable: vi.fn(async () => {
      c.enabled = false;
    }),
    predictVolts: vi.fn((p: Pair) => PAIR({ ...p.left }, { ...p.right })),
    applyStreamedPos: vi.fn(),
    createStream: vi.fn(async (_initial: Pair) => {
      const h = {
        id: streams.length,
        update: vi.fn((_p: Pair, _o?: { force?: boolean }) => true),
        close: vi.fn(async () => {}),
      };
      streams.push(h);
      return h;
    }),
    uploadTrajectory: vi.fn(async (_spec: TrajectorySpec) => {
      const h = makeTrajectoryHandle(trajectories.length);
      trajectories.push(h);
      return h;
    }),
    streams,
    trajectories,
  };
  return c;
}

let node: ControllerNode | null = null;

beforeEach(() => {
  nowNs = 1_000_000_000n;
  setHostClock(() => nowNs);
  mirrorHistory.clear();
});

afterEach(() => {
  node?.dispose();
  node = null;
  resetControllerNodeForTest();
  resetTopologyStateForTest();
  mirrorHistory.clear();
  setHostClock(() => process.hrtime.bigint());
  vi.restoreAllMocks();
});

/** A node with a bound controller and an input whose MCU stream exists. */
async function withStream(c = makeController()) {
  node = new ControllerNode();
  node.bindController(c as never);
  const input = node.openPosition("servo", { initial: ORIGIN });
  input.update(PAIR(P(1, 1), P(1, 1)));
  await tick(); // lazy CREATE lands
  expect(c.streams.length).toBe(1);
  return { c, input, n: node };
}

// --- (1) gating + exclusivity -------------------------------------------------

describe("openTrajectory — gating and exclusivity", () => {
  it("requires a bound controller", async () => {
    node = new ControllerNode();
    await expect(node.openTrajectory(SPEC, { name: "ml" })).rejects.toThrow(
      /bound controller/,
    );
  });

  it("requires firmware >= 2.2.0 (v2.1 rejected before anything is uploaded)", async () => {
    node = new ControllerNode();
    const c = makeController({ v22: false });
    node.bindController(c as never);
    await expect(node.openTrajectory(SPEC, { name: "ml" })).rejects.toThrow(
      /2\.2\.0/,
    );
    expect(c.uploadTrajectory).not.toHaveBeenCalled();
    expect(c.enable).not.toHaveBeenCalled();
    expect(node.trajectorySnapshot()).toBeNull();
  });

  it("refuses a second open — also while the first is still uploading", async () => {
    node = new ControllerNode();
    const c = makeController();
    node.bindController(c as never);
    const first = node.openTrajectory(SPEC, { name: "a" });
    await expect(node.openTrajectory(SPEC, { name: "b" })).rejects.toThrow(
      /already open.*close it first/,
    );
    const t = await first;
    await expect(node.openTrajectory(SPEC, { name: "b" })).rejects.toThrow(
      /already open/,
    );
    expect(c.uploadTrajectory).toHaveBeenCalledTimes(1);
    await t.close();
    // The slot frees on close.
    const again = await node.openTrajectory(SPEC, { name: "b" });
    expect(again.state).toBe("ready");
    await again.close();
  });

  it("a failed upload frees the slot (and disables iff the node enabled)", async () => {
    node = new ControllerNode();
    const c = makeController();
    c.uploadTrajectory.mockRejectedValueOnce(new Error("Trajectory pool full"));
    node.bindController(c as never);
    await expect(node.openTrajectory(SPEC, { name: "ml" })).rejects.toThrow(
      /pool full/,
    );
    expect(c.enable).toHaveBeenCalledTimes(1);
    expect(c.disable).toHaveBeenCalledTimes(1);
    expect(node.trajectorySnapshot()).toBeNull();
  });
});

// --- (2) enable lifecycle -----------------------------------------------------

describe("openTrajectory — enable lifecycle", () => {
  it("enables on open and disables on close when the node enabled it", async () => {
    node = new ControllerNode();
    const c = makeController();
    node.bindController(c as never);
    const t = await node.openTrajectory(SPEC, { name: "ml" });
    expect(c.enable).toHaveBeenCalledTimes(1);
    expect(t.state).toBe("ready");
    expect(t.id).toBe(0);
    await t.close();
    expect(c.disable).toHaveBeenCalledTimes(1);
    expect(t.state).toBe("closed");
  });

  it("disables a device that was already on when the last lease ends", async () => {
    node = new ControllerNode();
    const c = makeController({ enabled: true });
    node.bindController(c as never);
    const t = await node.openTrajectory(SPEC, { name: "ml" });
    await t.close();
    expect(c.disable).toHaveBeenCalledTimes(1);
  });

  it("counts with the position inputs: disable only when the last of them closes", async () => {
    const { c, input, n } = await withStream();
    const t = await n.openTrajectory(SPEC, { name: "ml" });
    await t.close();
    expect(c.disable).not.toHaveBeenCalled(); // the input is still open
    const t2 = await n.openTrajectory(SPEC, { name: "ml" });
    await input.close();
    expect(c.disable).not.toHaveBeenCalled(); // the trajectory is still open
    await t2.close();
    expect(c.disable).toHaveBeenCalledTimes(1);
  });

  it("close() stops a running trajectory and DELETEs the table", async () => {
    node = new ControllerNode();
    const c = makeController();
    node.bindController(c as never);
    const t = await node.openTrajectory(SPEC, { name: "ml" });
    await t.start();
    await t.close();
    const h = c.trajectories[0]!;
    expect(h.stop).toHaveBeenCalledTimes(1);
    expect(h.dispose).toHaveBeenCalledTimes(1);
    expect(h.listenerCount).toBe(0);
  });

  it("close() is best-effort on a REJecting / gone device", async () => {
    node = new ControllerNode();
    const c = makeController();
    node.bindController(c as never);
    const t = await node.openTrajectory(SPEC, { name: "ml" });
    await t.start();
    const h = c.trajectories[0]!;
    h.stop.mockRejectedValueOnce(new Error("gone"));
    h.dispose.mockRejectedValueOnce(new Error("gone"));
    await expect(t.close()).resolves.toBeUndefined();
    expect(node.trajectorySnapshot()).toBeNull();
  });
});

// --- (3) input holding --------------------------------------------------------

describe("position inputs while a trajectory runs", () => {
  it("holds pushes (nothing sent or recorded) and re-asserts the latest on stop", async () => {
    const { c, input, n } = await withStream();
    const stream = c.streams[0]!;
    const t = await n.openTrajectory(SPEC, { name: "ml" });
    await t.start(undefined, 0);
    expect(c.trajectories[0]!.start).toHaveBeenCalledWith(undefined, 0);
    expect(t.state).toBe("running");

    const record = vi.spyOn(mirrorHistory, "record");
    stream.update.mockClear();
    const out = input.update(PAIR(P(5, 5), P(6, 6)));
    input.update(PAIR(P(7, 7), P(8, 8)));
    expect(out).toEqual(PAIR(P(1, 1), P(1, 1))); // last predicted — mirror not ours
    expect(stream.update).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
    expect(n.trajectorySnapshot()!.heldPushes).toBe(2);

    advance(1_000n);
    await t.stop();
    expect(t.state).toBe("ready");
    // The latest held pose, FORCED past the gate (the firmware HOLDs the
    // trajectory's last position until the next stream write).
    expect(stream.update).toHaveBeenCalledTimes(1);
    expect(stream.update).toHaveBeenCalledWith(PAIR(P(7, 7), P(8, 8)), {
      force: true,
    });
    expect(record).toHaveBeenCalledWith(nowNs, P(7, 7), P(8, 8));

    // Normal streaming afterwards.
    input.update(PAIR(P(9, 9), P(9, 9)));
    expect(stream.update).toHaveBeenLastCalledWith(PAIR(P(9, 9), P(9, 9)));
    await t.close();
    await input.close();
  });

  it("re-takes the DAC even with no push during the run (pre-run target)", async () => {
    const { c, n } = await withStream();
    const stream = c.streams[0]!;
    const t = await n.openTrajectory(SPEC, { name: "ml" });
    await t.start();
    stream.update.mockClear();
    await t.stop();
    expect(stream.update).toHaveBeenCalledWith(PAIR(P(1, 1), P(1, 1)), {
      force: true,
    });
    await t.close();
  });

  it("an ENDED run-level push ends the run and resumes the inputs", async () => {
    const { c, input, n } = await withStream();
    const stream = c.streams[0]!;
    const t = await n.openTrajectory(SPEC, { name: "ml" });
    await t.start(undefined, 3);
    input.update(PAIR(P(2, 2), P(2, 2))); // held
    stream.update.mockClear();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    c.trajectories[0]!.push({ marker: null, cycle: 3, status: "ENDED" });
    expect(t.state).toBe("ready");
    expect(stream.update).toHaveBeenCalledWith(PAIR(P(2, 2), P(2, 2)), {
      force: true,
    });
    expect(warn).toHaveBeenCalledTimes(1);
    await t.close();
  });

  it("a failed START un-holds the inputs", async () => {
    const { c, input, n } = await withStream();
    const t = await n.openTrajectory(SPEC, { name: "ml" });
    c.trajectories[0]!.start.mockRejectedValueOnce(
      new Error("system is not enabled"),
    );
    await expect(t.start()).rejects.toThrow(/not enabled/);
    expect(t.state).toBe("ready");
    c.streams[0]!.update.mockClear();
    input.update(PAIR(P(3, 3), P(3, 3)));
    expect(c.streams[0]!.update).toHaveBeenCalledWith(PAIR(P(3, 3), P(3, 3)));
    await t.close();
  });

  it("start() refuses while already running", async () => {
    node = new ControllerNode();
    const c = makeController();
    node.bindController(c as never);
    const t = await node.openTrajectory(SPEC, { name: "ml" });
    await t.start();
    await expect(t.start()).rejects.toThrow(/already running/);
    await t.close();
  });
});

// --- (4) push routing ----------------------------------------------------------

describe("trajectory push routing", () => {
  it("OK pushes reach mirror history; every push reaches onFrame", async () => {
    node = new ControllerNode();
    const c = makeController();
    node.bindController(c as never);
    const t = await node.openTrajectory(SPEC, { name: "ml" });
    const frames: TrajectoryFrameOutcome[] = [];
    t.onFrame((f) => frames.push(f));
    await t.start();
    const h = c.trajectories[0]!;

    h.push({
      marker: 1,
      cycle: 4,
      status: "OK",
      frameId: 42,
      tTrigger: 5_000_000n,
      tExposure: 5_250_000n,
      left: P(0.5, -0.5),
      right: P(0.25, 0.75),
    });
    // History: the exposure-averaged position at the exposure host time.
    expect(mirrorHistory.mirrorAt(5_250_000n)).toMatchObject({
      left: P(0.5, -0.5),
      right: P(0.25, 0.75),
      interpolated: true,
    });

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const record = vi.spyOn(mirrorHistory, "record");
    for (const status of ["STROBE_TIMEOUT", "BUSY", "CANCELLED"] as const)
      h.push({ marker: 0, cycle: 5, status, tTrigger: 6_000_000n });
    h.push({ marker: 0, cycle: 6, status: "STROBE_TIMEOUT" }); // rate-limited
    expect(record).not.toHaveBeenCalled();
    expect(frames.map((f) => f.status)).toEqual([
      "OK",
      "STROBE_TIMEOUT",
      "BUSY",
      "CANCELLED",
      "STROBE_TIMEOUT",
    ]);
    expect(warn).toHaveBeenCalledTimes(3); // one per status within the window
    expect(t.state).toBe("running"); // a marker-level CANCELLED does not end the run
    expect(node.trajectorySnapshot()!.statusCounts).toEqual({
      OK: 1,
      STROBE_TIMEOUT: 2,
      BUSY: 1,
      CANCELLED: 1,
    });
    await t.close();
  });

  it("stats: cycles seen + lateness vs the expected phase", async () => {
    node = new ControllerNode();
    const c = makeController();
    node.bindController(c as never);
    const t = await node.openTrajectory(SPEC, { name: "ml" });
    const startNs = 2_000_000_000n;
    await t.start(startNs);
    expect(c.trajectories[0]!.start).toHaveBeenCalledWith(startNs, 0);
    // cycle 3, marker 1 (7 000 µs): expected = start + 3·10 ms + 7 ms; 12 µs late.
    const expected = expectedTriggerNs(startNs, 3, 10_000, 7_000);
    expect(expected).toBe(startNs + 37_000_000n);
    c.trajectories[0]!.push({
      marker: 1,
      cycle: 3,
      tTrigger: expected + 12_000n,
      tExposure: expected + 100_000n,
    });
    expect(node.trajectorySnapshot()).toMatchObject({
      name: "ml",
      id: 0,
      state: "running",
      running: true,
      periodUs: 10_000,
      markers: 2,
      cyclesSeen: 4,
      lastMarker: 1,
      lastCycle: 3,
      lastLatenessUs: 12,
      latenessExact: true,
    });
    await t.close();
  });

  it("a re-ping that moves the clock offset does not step the lateness", async () => {
    node = new ControllerNode();
    const c = makeController();
    node.bindController(c as never);
    const t = await node.openTrajectory(SPEC, { name: "ml" });
    const startNs = 2_000_000_000n;
    await t.start(startNs);
    const h = c.trajectories[0]!;
    h.push({ marker: 0, cycle: 3, tTrigger: expectedTriggerNs(startNs, 3, 10_000, 2_000) + 9_000n });
    expect(node.trajectorySnapshot()!.lastLatenessUs).toBe(9);
    // Pushes decoded after a +40 µs offset move read 40 µs later in host ns;
    // the start re-bases by the same amount.
    c.clockOffsetNs += 40_000n;
    h.push({ marker: 0, cycle: 4, tTrigger: expectedTriggerNs(startNs, 4, 10_000, 2_000) + 9_000n + 40_000n });
    expect(node.trajectorySnapshot()!.lastLatenessUs).toBe(9);
    await t.close();
  });
});

// --- (5) unbind / rebind --------------------------------------------------------

describe("trajectory across controller unbind / rebind", () => {
  it("unbind → detached, onFrame stops, rebind reported, reupload is manual", async () => {
    node = new ControllerNode();
    const c1 = makeController();
    node.bindController(c1 as never);
    const t = await node.openTrajectory(SPEC, { name: "ml" });
    const states: Array<[string, boolean]> = [];
    t.onStateChange((s, d) => states.push([s, d.controllerAvailable]));
    const frames: TrajectoryFrameOutcome[] = [];
    t.onFrame((f) => frames.push(f));
    await t.start();
    const h1 = c1.trajectories[0]!;

    await node.unbindController();
    expect(t.state).toBe("detached");
    expect(t.id).toBeNull();
    expect(h1.listenerCount).toBe(0);
    h1.push({ status: "OK" }); // a straggler from the old device
    expect(frames).toHaveLength(0);
    await expect(t.start()).rejects.toThrow(/detached/);

    const c2 = makeController({ port: "/dev/v22b" });
    node.bindController(c2 as never);
    expect(c2.uploadTrajectory).not.toHaveBeenCalled(); // never automatic
    expect(states).toEqual([
      ["running", false],
      ["detached", false],
      ["detached", true],
    ]);

    await t.reupload();
    expect(c2.uploadTrajectory).toHaveBeenCalledWith(SPEC);
    expect(t.state).toBe("ready");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    c2.trajectories[0]!.push({ status: "BUSY" });
    expect(frames.map((f) => f.status)).toEqual(["BUSY"]);
    await t.close();
    expect(c2.trajectories[0]!.dispose).toHaveBeenCalledTimes(1);
    expect(h1.dispose).not.toHaveBeenCalled(); // the old table went with the old device
  });

  it("a controller SWAP without unbind detaches too; inputs are no longer held", async () => {
    const { input, n } = await withStream();
    const t = await n.openTrajectory(SPEC, { name: "ml" });
    await t.start();
    const c2 = makeController({ port: "/dev/other" });
    n.bindController(c2 as never);
    expect(t.state).toBe("detached");
    input.update(PAIR(P(4, 4), P(4, 4)));
    await tick();
    expect(c2.createStream).toHaveBeenCalledTimes(1); // streaming on the new device
    await t.close();
    await input.close();
  });

  it("closing a detached trajectory frees the slot without wire traffic", async () => {
    node = new ControllerNode();
    const c = makeController();
    node.bindController(c as never);
    const t = await node.openTrajectory(SPEC, { name: "ml" });
    await node.unbindController();
    await t.close();
    expect(c.trajectories[0]!.dispose).not.toHaveBeenCalled();
    expect(node.trajectorySnapshot()).toBeNull();
  });
});

describe("trajectory graph wiring", () => {
  it("shows the trajectory as a named controller input while open", async () => {
    node = new ControllerNode();
    const c = makeController();
    node.bindController(c as never);
    const t = await node.openTrajectory(SPEC, { name: "mirrorlink" });
    let topo = buildTopology({
      listPipes: () => [],
      workloads: () => ({}),
      now: () => 0,
    });
    expect(topo.nodes.find((x) => x.id === trajectoryNodeId())).toMatchObject({
      kind: "trajectory",
      transport: "native",
    });
    expect(topo.edges).toContainEqual(
      expect.objectContaining({
        from: trajectoryNodeId(),
        to: "controller",
        port: "mirrorlink",
      }),
    );
    await t.close();
    topo = buildTopology({
      listPipes: () => [],
      workloads: () => ({}),
      now: () => 0,
    });
    expect(topo.nodes.find((x) => x.id === trajectoryNodeId())).toBeUndefined();
    expect(topo.edges.find((e) => e.port === "mirrorlink")).toBeUndefined();
  });
});

describe("RateLimitedLog", () => {
  it("logs once per key per window and reports the suppressed count", () => {
    let t = 0;
    const lines: string[] = [];
    const log = new RateLimitedLog(
      1000,
      (m) => lines.push(m),
      () => t,
    );
    log.note("A", "a1");
    log.note("A", "a2");
    log.note("B", "b1");
    t = 999;
    log.note("A", "a3");
    t = 1000;
    log.note("A", "a4");
    expect(lines).toEqual(["a1", "b1", "a4 (+2 suppressed)"]);
  });
});

describe("independent trajectory lanes",()=>{
  const left:TrajectorySpec={...SPEC,leftOnly:true,markers:SPEC.markers!.map(m=>({...m,cameras:["L"]}))};
  const right:TrajectorySpec={...SPEC,rightOnly:true,periodUs:20000,markers:SPEC.markers!.map(m=>({...m,cameras:["R"]}))};
  it("admits disjoint lanes and refuses overlapping or full-mask owners",async()=>{
    node=new ControllerNode();const c=makeController();node.bindController(c as never);
    const l=await node.openTrajectory(left,{name:"left"});
    const r=await node.openTrajectory(right,{name:"right"});
    expect(c.uploadTrajectory).toHaveBeenCalledTimes(2);
    expect(node.statsSnapshot().trajectories).toHaveLength(2);
    await expect(node.openTrajectory(left,{name:"left-again"})).rejects.toThrow(/already open/);
    await expect(node.openTrajectory(SPEC,{name:"both"})).rejects.toThrow(/already open/);
    await l.close();expect(c.disable).not.toHaveBeenCalled();
    await r.close();expect(c.disable).toHaveBeenCalledTimes(1);
  });
  it("keeps inputs held after stopping one lane and resumes after the final lane",async()=>{
    const {c,input,n}=await withStream();const stream=c.streams[0]!;
    const l=await n.openTrajectory(left,{name:"left"});
    const r=await n.openTrajectory(right,{name:"right"});
    await l.start(nowNs+1000000n);await r.start(nowNs+2000000n);
    stream.update.mockClear();input.update(PAIR(P(3,4),P(5,6)));
    expect(stream.update).not.toHaveBeenCalled();
    await l.stop();expect(r.state).toBe("running");
    expect(stream.update).not.toHaveBeenCalled();
    await l.close();expect(stream.update).not.toHaveBeenCalled();
    await r.stop();expect(stream.update).toHaveBeenCalledWith(PAIR(P(3,4),P(5,6)),{force:true});
    await r.close();await input.close();
  });
  it("holds idle inputs through a stopped lane's exposure drain until close",async()=>{
    const {c,input,n}=await withStream();const stream=c.streams[0]!;
    const l=await n.openTrajectory(left,{name:"left"});await l.start();stream.update.mockClear();
    await l.stop(true);input.update(PAIR(P(3,4),P(5,6)));
    expect(stream.update).not.toHaveBeenCalled();
    await l.close();expect(stream.update).toHaveBeenCalledWith(PAIR(P(3,4),P(5,6)),{force:true});
    await input.close();
  });
  it("requires the independent-clock firmware capability before uploading",async()=>{
    node=new ControllerNode();const c=makeController({v23:false});node.bindController(c as never);
    await expect(node.openTrajectory(left,{name:"left"})).rejects.toThrow(/2.3.0/);
    expect(c.uploadTrajectory).not.toHaveBeenCalled();
  });
  it("detaches both lanes on disconnect",async()=>{
    node=new ControllerNode();const c=makeController();node.bindController(c as never);
    const l=await node.openTrajectory(left,{name:"left"});const r=await node.openTrajectory(right,{name:"right"});
    await l.start();await r.start();await node.unbindController();
    expect(l.state).toBe("detached");expect(r.state).toBe("detached");
  });
});
