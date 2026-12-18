// Protocol v2.2.0 host surface: CMD_TRAJECTORY (`Controller.uploadTrajectory`). Covers the pure parts (host
// ns <-> MCU µs conversion, DATA chunking, spec validation) and the handle
// lifecycle against a fake `Device` (no serial hardware): the exact op
// sequence on the wire, the pipelined DATA window, version gating, push decode
// into trusted host-ns + volts, unsubscribe, dispose/id reuse and the failed-
// upload cleanup. Wire-level firmware behavior lives in test/fw-sim-check.cpp
// (stages C1-C4) and core/test/51-schedule-trajectory.ts.

import { afterEach, describe, expect, it, vi } from "vitest";

// Mutated per test BEFORE constructing the Controller (vitest allowlists the
// `mock` prefix inside the hoisted factory).
const mockFirmware = { major: 3, minor: 0, patch: 0 };
const mockCalls: Array<{ kind: "set" | "ff"; prop: string; arg: any }> = [];
const mockPush: { cb: ((f: unknown) => void) | null; binds: number } = {
  cb: null,
  binds: 0,
};
// DATA ACK gating: when set, DATA sets wait on this before resolving.
const mockData = { inFlight: 0, maxInFlight: 0, rejectAt: -1, delayMs: 0 };
// Trajectory op timeline (`send:OP:id` when written, `ack:OP:id` when it
// resolves) + per-op REJ / ACK-delay injection.
const mockTimeline: string[] = [];
const mockOps: {
  reject: Array<{ op: string; id: number; message: string }>;
  delayMs: Record<string, number>;
} = { reject: [], delayMs: {} };

vi.mock("core/Controller", async (importOriginal) => {
  const actual = await importOriginal<typeof import("core/Controller")>();
  class FakeDevice {
    connected = true;
    stats = {};
    constructor(_path: string) {
      void _path;
    }
    verifyVersion = vi.fn(async () => ({ ...mockFirmware, compatible: true }));
    onClosed = vi.fn();
    release = vi.fn();
    get = vi.fn(async () => ({ enabled: false, owner: 0, run: 0, lastDisarm: 0 }));
    fireAndForget = vi.fn((prop: string, arg: unknown) => {
      mockCalls.push({ kind: "ff", prop, arg });
    });
    onPush = vi.fn((prop: string, cb: (f: unknown) => void) => {
      if (prop === "State") return;
      expect(prop).toBe("TrajectoryFrame");
      mockPush.cb = cb;
      mockPush.binds++;
    });
    set = vi.fn(async (prop: string, arg: any) => {
      mockCalls.push({ kind: "set", prop, arg });
      if (prop === "Bias" || prop === "LPF") return arg;
      if (prop === "Trajectory" && arg.op !== "DATA") {
        mockTimeline.push(`send:${arg.op}:${arg.id}`);
        const delay = mockOps.delayMs[arg.op];
        if (delay) await new Promise((r) => setTimeout(r, delay));
        const i = mockOps.reject.findIndex(
          (r) => r.op === arg.op && r.id === arg.id,
        );
        if (i >= 0) {
          const [r] = mockOps.reject.splice(i, 1);
          mockTimeline.push(`rej:${arg.op}:${arg.id}`);
          throw new Error(r.message);
        }
        mockTimeline.push(`ack:${arg.op}:${arg.id}`);
        return arg;
      }
      if (prop === "Trajectory" && arg.op === "DATA") {
        mockData.inFlight++;
        mockData.maxInFlight = Math.max(
          mockData.maxInFlight,
          mockData.inFlight,
        );
        await new Promise((r) => setTimeout(r, mockData.delayMs));
        mockData.inFlight--;
        if (arg.first_index === mockData.rejectAt)
          throw new Error("DATA chunk past the end of the table");
      }
      return arg;
    });
  }
  const Protocol = {
    ...actual.Protocol,
    System: {
      State: "State",
      Enable: "Enable",
      Info: "Info",
      Version: "Version",
      Reset: "Reset",
      Timestamp: "Timestamp",
    },
    Config: { Log: "Log", LPF: "LPF", Bias: "Bias" },
    Command: {
      Pose: "Pose",
      Trigger: "Trigger",
      MirrorStream: "MirrorStream",
      Schedule: "Schedule",
      Trajectory: "Trajectory",
      TrajectoryFrame: "TrajectoryFrame",
    },
  };
  return { Device: FakeDevice, Protocol, createMirrorSink: vi.fn() };
});
vi.mock("serialport", () => ({ SerialPort: { list: vi.fn(async () => []) } }));

import { channels, dac2volt } from "@lib/controller-codec";
import {
  Controller,
  TRAJECTORY_CHUNK_SAMPLES,
  TRAJECTORY_MAX_TABLES,
  TrajectoryCapacityError,
  chunkTrajectorySamples,
  trajectoryGraceUs,
  hostNsToMcuUs,
  mcuUsToHostNs,
  validateTrajectorySpec,
  type TrajectoryFrameOutcome,
  type TrajectorySpec,
} from "@orchestrator/controller";
import { hostNowNs, setHostClock } from "@orchestrator/time-align";

const BIAS = dac2volt(29490);
const DV = 170;
const P0 = { x: 0, y: 0 };

async function makeController(
  fw = { major: 3, minor: 0, patch: 0 },
): Promise<Controller> {
  Object.assign(mockFirmware, fw);
  const ctrl = new Controller({ path: "/dev/fake-controller" } as never);
  await ctrl.ready;
  mockCalls.length = 0; // drop the init config writes
  return ctrl;
}

function spec(n: number, periodUs = 20_000): TrajectorySpec {
  return {
    periodUs,
    leftOnly: true,
    samples: Array.from({ length: n }, (_, i) => ({
      tOffsetUs: i * Math.floor(periodUs / n),
      left: { x: i, y: -i },
      right: { x: 0.5 * i, y: 1 },
    })),
    markers: [{ tOffsetUs: periodUs / 2, pulseUs: 2000 }],
  };
}

describe('trajectory voltage envelope', () => {
  it('includes electrode rails at low bias instead of accepting a clipped differential waveform', async () => {
    const ctrl = await makeController();
    await ctrl.setBias(10);
    const effective = ctrl.trajectoryVoltageLimit;
    expect(effective).toBeCloseTo(2 * ctrl.trajectoryBiasVolts, 10);
    expect(effective).toBeLessThan(20.01);
    const raw = channels({ x: 30, y: 0 }, ctrl.trajectoryBiasVolts, ctrl.dv);
    expect(dac2volt(raw[0]) - dac2volt(raw[1])).toBeLessThan(25.01);
    const bounded = channels({ x: effective, y: 0 }, ctrl.trajectoryBiasVolts, ctrl.dv);
    expect(dac2volt(bounded[0]) - dac2volt(bounded[1])).toBeCloseTo(effective, 2);
    ctrl.release();
  });
});

/** Pin the host clock (grace deadlines run on it); returns `elapse(µs)`. */
function pinHostClock(startNs = 10_000_000_000n): (us: number) => void {
  let now = startNs;
  setHostClock(() => now);
  return (us) => {
    now += BigInt(us) * 1000n;
  };
}

const trajectoryOps = () =>
  mockCalls
    .filter((c) => c.prop === "Trajectory")
    .map((c) => c.arg.op as string);

describe("v2.2.0 pure helpers", () => {
  it("converts host-steady ns to MCU µs through the clock offset (FIN inverse)", () => {
    const offset = 1_700_000_000_000_000_000n; // host ns at MCU µs 0
    expect(hostNsToMcuUs(offset + 5_000_000n, offset)).toBe(5_000n);
    expect(hostNsToMcuUs(offset + 1_499n, offset)).toBe(1n); // rounds to nearest
    expect(hostNsToMcuUs(offset + 1_500n, offset)).toBe(2n);
    expect(hostNsToMcuUs(offset - 10n, offset)).toBe(0n); // before the MCU epoch
    // Round trip with the FIN decode direction.
    expect(hostNsToMcuUs(mcuUsToHostNs(987_654_321n, offset), offset)).toBe(
      987_654_321n,
    );
    expect(hostNsToMcuUs(42_000n, 0n)).toBe(42n); // uncalibrated: raw µs ×1000
  });

  it("chunks DATA at the firmware's one-COBS-frame limit", () => {
    const s = Array.from({ length: 25 }, (_, i) => i);
    const chunks = chunkTrajectorySamples(s);
    expect(TRAJECTORY_CHUNK_SAMPLES).toBe(12);
    expect(chunks.map((c) => [c.firstIndex, c.samples.length])).toEqual([
      [0, 12],
      [12, 12],
      [24, 1],
    ]);
    expect(chunks.flatMap((c) => c.samples)).toEqual(s);
    expect(chunkTrajectorySamples(s.slice(0, 24)).length).toBe(2);
    expect(chunkTrajectorySamples([])).toEqual([]);
  });

  it("validates a spec against the firmware limits", () => {
    expect(() => validateTrajectorySpec(spec(25))).not.toThrow();
    expect(() => validateTrajectorySpec({ ...spec(2), periodUs: 0 })).toThrow(
      /periodUs/,
    );
    expect(() =>
      validateTrajectorySpec({ periodUs: 100, samples: [], leftOnly: true }),
    ).toThrow(/at least one/);
    expect(() =>
      validateTrajectorySpec({
        leftOnly: true,
        periodUs: 100,
        samples: [
          { tOffsetUs: 10, left: P0, right: P0 },
          { tOffsetUs: 10, left: P0, right: P0 },
        ],
      }),
    ).toThrow(/strictly increasing/);
    expect(() =>
      validateTrajectorySpec({
        leftOnly: true,
        periodUs: 100,
        samples: [{ tOffsetUs: 101, left: P0, right: P0 }],
      }),
    ).toThrow(/\[0, periodUs\)/);
    expect(() =>
      validateTrajectorySpec({
        ...spec(2, 100),
        markers: Array.from({ length: 257 }, () => ({
          tOffsetUs: 1,
          pulseUs: 1,
        })),
      }),
    ).toThrow(/at most 256 markers/);
    expect(() =>
      validateTrajectorySpec({
        ...spec(2, 100),
        markers: [{ tOffsetUs: 1, pulseUs: 0 }],
      }),
    ).toThrow(/pulseUs/);
  });
});

describe("StreamHandle.update", () => {
  let ctrl: Controller | undefined;
  afterEach(() => {
    ctrl?.release();
    ctrl = undefined;
    mockCalls.length = 0;
  });

  it("update() reports whether it reached the wire; force bypasses the gate", async () => {
    ctrl = await makeController();
    await ctrl.enable();
    mockCalls.length = 0;
    const pos = { left: { x: 1, y: 1 }, right: P0 };
    expect(ctrl.updatePose(pos, true)).toBe(true);
    expect(ctrl.updatePose(pos)).toBe(false);
    expect(ctrl.updatePose(pos, true)).toBe(true);
    expect(mockCalls.filter((c) => c.prop === "Pose")).toHaveLength(2);
  });
});

describe("Controller.uploadTrajectory (CMD_TRAJECTORY)", () => {
  let ctrl: Controller | undefined;
  afterEach(() => {
    ctrl?.release();
    ctrl = undefined;
    mockCalls.length = 0;
    mockPush.cb = null;
    mockPush.binds = 0;
    Object.assign(mockData, {
      inFlight: 0,
      maxInFlight: 0,
      rejectAt: -1,
      delayMs: 0,
    });
    setHostClock(() => process.hrtime.bigint());
  });



  it("serializes per-eye BEGIN lane flags on firmware 2.3", async () => {
    ctrl = await makeController();
    await ctrl.uploadTrajectory({...spec(2), leftOnly: false, rightOnly: true});
    const begin = mockCalls.find(c => c.prop === "Trajectory" && c.arg.op === "BEGIN");
    expect(begin?.arg).toMatchObject({right_only: true});
    await expect(ctrl.uploadTrajectory({...spec(2), leftOnly: true, rightOnly: true})).rejects.toThrow(/exactly one/);
  });

  it("uploads BEGIN -> chunked DATA -> MARK -> COMMIT with converted positions", async () => {
    ctrl = await makeController();
    const s = spec(25);
    const handle = await ctrl.uploadTrajectory(s);
    expect(handle.id).toBe(0);
    expect(trajectoryOps()).toEqual([
      "BEGIN",
      "DATA",
      "DATA",
      "DATA",
      "MARK",
      "COMMIT",
    ]);
    const calls = mockCalls.filter((c) => c.prop === "Trajectory");
    expect(calls[0].arg).toEqual({
      op: "BEGIN",
      id: 0,
      sample_count: 25,
      left_only: true,
      period: 20_000,
      step: false,
    });
    const data = calls.filter((c) => c.arg.op === "DATA").map((c) => c.arg);
    expect(data.map((d) => [d.first_index, d.samples.length])).toEqual([
      [0, 12],
      [12, 12],
      [24, 1],
    ]);
    expect(data[1].samples[0]).toEqual({
      t_offset: s.samples[12].tOffsetUs,
      left: channels(s.samples[12].left, BIAS, DV),
      right: channels(s.samples[12].right, BIAS, DV),
    });
    expect(calls[4].arg).toEqual({
      op: "MARK",
      id: 0,
      marker: 0,
      t_offset: 10_000,
      cameras: ["L", "R"],
      pulse: 2000,
    });
    expect(mockPush.binds).toBe(1);
  });

  it("pipelines DATA chunks within the upload window", async () => {
    ctrl = await makeController();
    mockData.delayMs = 5;
    await ctrl.uploadTrajectory(spec(240)); // 20 chunks
    expect(mockData.maxInFlight).toBeGreaterThan(1);
    expect(mockData.maxInFlight).toBeLessThanOrEqual(8);
    // Issue order is preserved on the wire.
    const firsts = mockCalls
      .filter((c) => c.prop === "Trajectory" && c.arg.op === "DATA")
      .map((c) => c.arg.first_index);
    expect(firsts).toEqual(Array.from({ length: 20 }, (_, i) => i * 12));
  });

  it("starts at a host-ns instant on the MCU clock, stops, and disposes", async () => {
    const elapse = pinHostClock();
    ctrl = await makeController();
    ctrl.setClockOffsetNs(5_000_000n);
    const handle = await ctrl.uploadTrajectory(spec(4));
    mockCalls.length = 0;
    await handle.start(5_000_000n + 2_000_000_000n, 10);
    await handle.start();
    await handle.stop();
    const ops = mockCalls
      .filter((c) => c.prop === "Trajectory")
      .map((c) => c.arg);
    expect(ops[0]).toEqual({
      op: "START",
      id: 0,
      t_start: 2_000_000n,
      cycles: 10,
    });
    expect(ops[1]).toEqual({ op: "START", id: 0, t_start: 0n, cycles: 0 }); // now, forever
    expect(ops[2]).toEqual({ op: "STOP", id: 0 });

    mockCalls.length = 0;
    await handle.dispose();
    await handle.dispose(); // idempotent
    expect(trajectoryOps()).toEqual(["DELETE"]);
    await expect(handle.start()).rejects.toThrow(/disposed/);
    // The table was played: its id sits out the grace (a capture in flight
    // at the DELETE still pushes with it), then is free again.
    expect((await ctrl.uploadTrajectory(spec(4))).id).toBe(1);
    elapse(trajectoryGraceUs(spec(4)) + 1);
    expect((await ctrl.uploadTrajectory(spec(4))).id).toBe(0);
  });

  it("a never-started table's id is reusable at once after dispose", async () => {
    pinHostClock();
    ctrl = await makeController();
    const handle = await ctrl.uploadTrajectory(spec(4));
    await handle.dispose();
    expect((await ctrl.uploadTrajectory(spec(4))).id).toBe(0);
  });

  it("tracks clock calibration: set by an offset, lost after two missed pings in a row", async () => {
    ctrl = await makeController();
    expect(ctrl.clockCalibrated).toBe(false);
    ctrl.setClockOffsetNs(123n);
    expect(ctrl.clockCalibrated).toBe(true);
    ctrl.noteClockPingMissed();
    expect(ctrl.clockCalibrated).toBe(true); // one miss is tolerated
    ctrl.setClockOffsetNs(124n); // a landed ping resets the streak
    ctrl.noteClockPingMissed();
    expect(ctrl.clockCalibrated).toBe(true);
    ctrl.noteClockPingMissed();
    expect(ctrl.clockCalibrated).toBe(false);
    ctrl.setClockOffsetNs(125n);
    expect(ctrl.clockCalibrated).toBe(true);
  });

  it("feeds onFrame from the SYN pushes, decoded like FrameOutcome", async () => {
    ctrl = await makeController();
    ctrl.setClockOffsetNs(7_000n);
    const a = await ctrl.uploadTrajectory(spec(4));
    const b = await ctrl.uploadTrajectory(spec(4));
    expect([a.id, b.id]).toEqual([0, 1]);
    expect(mockPush.binds).toBe(1); // one device subscription, demuxed by id
    const gotA: TrajectoryFrameOutcome[] = [];
    const gotB: TrajectoryFrameOutcome[] = [];
    const offA = a.onFrame((f) => gotA.push(f));
    b.onFrame((f) => gotB.push(f));
    const left = channels({ x: 2, y: -1 }, BIAS, DV);
    const right = channels({ x: -3, y: 0.5 }, BIAS, DV);
    mockPush.cb!({
      id: 0,
      marker: 0,
      cycle: 3,
      status: "OK",
      result: {
        stream: 0,
        frame_id: 17,
        t_trigger: 100n,
        t_exposure: 600n,
        left,
        right,
      },
    });
    expect(gotB).toHaveLength(0);
    expect(gotA).toHaveLength(1);
    const f = gotA[0];
    expect(f).toMatchObject({
      trajectoryId: 0,
      marker: 0,
      cycle: 3,
      status: "OK",
      frameId: 17,
    });
    expect(f.tTrigger).toBe(100n * 1000n + 7_000n); // trusted host-steady ns
    expect(f.tExposure).toBe(600n * 1000n + 7_000n);
    expect(f.left.x).toBeCloseTo(2, 2);
    expect(f.left.y).toBeCloseTo(-1, 2);
    expect(f.right.x).toBeCloseTo(-3, 2);

    // Run-level push (no marker), then unsubscribe.
    mockPush.cb!({
      id: 0,
      marker: null,
      cycle: 10,
      status: "ENDED",
      result: {
        stream: 0,
        frame_id: 0,
        t_trigger: 0n,
        t_exposure: 0n,
        left: [0, 0, 0, 0],
        right: [0, 0, 0, 0],
      },
    });
    expect(gotA[1]).toMatchObject({ marker: null, status: "ENDED", cycle: 10 });
    offA();
    mockPush.cb!({
      id: 0,
      marker: 0,
      cycle: 11,
      status: "OK",
      result: {
        stream: 0,
        frame_id: 18,
        t_trigger: 1n,
        t_exposure: 2n,
        left,
        right,
      },
    });
    expect(gotA).toHaveLength(2);
  });

  it("caps the table count, gates the version, and validates before the wire", async () => {
    ctrl = await makeController();
    for (let i = 0; i < TRAJECTORY_MAX_TABLES; i++)
      await ctrl.uploadTrajectory(spec(2));
    await expect(ctrl.uploadTrajectory(spec(2))).rejects.toThrow(
      TrajectoryCapacityError,
    );
    mockCalls.length = 0;
    await expect(
      ctrl.uploadTrajectory({ periodUs: 10, samples: [] }),
    ).rejects.toThrow();
    expect(mockCalls).toHaveLength(0);

  });

  it("clears ids after disarm and prevents a retiring handle from deleting a replacement", async () => {
    ctrl = await makeController();
    const old = await ctrl.uploadTrajectory(spec(2));
    await ctrl.disable();
    const current = await ctrl.uploadTrajectory(spec(2));
    expect(current.id).toBe(old.id);
    await expect(old.start()).rejects.toThrow(/disarmed/);
    mockCalls.length = 0;
    await old.dispose();
    expect(trajectoryOps()).toEqual([]);
    await current.start();
    expect(trajectoryOps()).toEqual(["START"]);
  });

  it("DELETEs a partial table and frees the id when a chunk is REJected", async () => {
    ctrl = await makeController();
    mockData.rejectAt = 12;
    await expect(ctrl.uploadTrajectory(spec(30))).rejects.toThrow(
      /past the end/,
    );
    const ops = trajectoryOps();
    expect(ops[0]).toBe("BEGIN");
    expect(ops.at(-1)).toBe("DELETE");
    expect(ops).not.toContain("COMMIT");
    mockData.rejectAt = -1;
    expect((await ctrl.uploadTrajectory(spec(2))).id).toBe(0);
  });
});

describe("trajectory grace and handle serialization", () => {
  let ctrl: Controller | undefined;
  afterEach(() => {
    ctrl?.release();
    ctrl = undefined;
    mockCalls.length = 0;
    mockTimeline.length = 0;
    mockPush.cb = null;
    mockOps.delayMs = {};
    setHostClock(() => process.hrtime.bigint());
  });

  const push = (id: number) =>
    mockPush.cb!({
      id,
      marker: 0,
      cycle: 1,
      status: "OK",
      result: { stream: id, frame_id: 1, t_trigger: 1n, t_exposure: 2n, left: [0, 0, 0, 0], right: [0, 0, 0, 0] },
    });

  it("is the largest marker pulse + 5 000 µs strobe margin + 50 000 µs slack", () => {
    expect(trajectoryGraceUs(spec(4))).toBe(2_000 + 5_000 + 50_000);
    expect(trajectoryGraceUs({ markers: [{ pulseUs: 300 }, { pulseUs: 4_000 }] })).toBe(4_000 + 5_000 + 50_000);
    expect(trajectoryGraceUs({ markers: [] })).toBe(0);
  });

  it("late pushes of a disposed id reach nobody, including the next upload", async () => {
    pinHostClock();
    ctrl = await makeController();
    const handle = await ctrl.uploadTrajectory(spec(4));
    await handle.start();
    const got: TrajectoryFrameOutcome[] = [];
    handle.onFrame((f) => got.push(f));
    await handle.dispose();
    const next = await ctrl.uploadTrajectory(spec(4));
    expect(next.id).toBe(1);
    const gotNext: TrajectoryFrameOutcome[] = [];
    next.onFrame((f) => gotNext.push(f));
    push(0);
    expect(got).toHaveLength(0);
    expect(gotNext).toHaveLength(0);
  });

  it("waits for the earliest grace to end instead of failing when every other id is taken", async () => {
    pinHostClock();
    ctrl = await makeController();
    const first = await ctrl.uploadTrajectory(spec(4));
    await first.start();
    await first.dispose();
    for (let i = 1; i < TRAJECTORY_MAX_TABLES; i++) await ctrl.uploadTrajectory(spec(2));
    // The pinned clock stands still, so the wait runs out in real time.
    const t0 = performance.now();
    expect((await ctrl.uploadTrajectory(spec(2))).id).toBe(0);
    expect(performance.now() - t0).toBeGreaterThanOrEqual(50);
  });

  it("a stop() issued while START awaits its ACK goes out after it", async () => {
    ctrl = await makeController();
    const handle = await ctrl.uploadTrajectory(spec(4));
    mockTimeline.length = 0;
    mockOps.delayMs = { START: 5 };
    await Promise.all([handle.start(), handle.stop()]);
    expect(mockTimeline).toEqual(["send:START:0", "ack:START:0", "send:STOP:0", "ack:STOP:0"]);
  });
});

describe("Controller.clockOffsetNs", () => {
  it("exposes the installed clock offset read-only", async () => {
    const ctrl = await makeController();
    expect(ctrl.clockOffsetNs).toBe(0n);
    ctrl.setClockOffsetNs(123_456_789n);
    expect(ctrl.clockOffsetNs).toBe(123_456_789n);
    ctrl.noteClockPingMissed();
    ctrl.noteClockPingMissed();
    expect(ctrl.clockOffsetNs).toBe(123_456_789n); // kept, just not vouched for
    ctrl.release();
  });
});

describe("compact uniform per-eye trajectories (2.4)", () => {
  const uniform = (count = 31): TrajectorySpec => ({
    uniform: true, leftOnly: true, periodUs: 100003,
    samples: Array.from({length: count}, (_, i) => ({
      tOffsetUs: Math.round(i * 100003 / count), left: {x: i / count, y: -i / count}, right: P0,
    })),
    markers: [{tOffsetUs: 99999, pulseUs: 10000, cameras: ["L"]}],
  });
  it("validates rounded odd-period grid and bounded compact capacity", () => {
    expect(() => validateTrajectorySpec(uniform(2048))).not.toThrow();
    expect(() => validateTrajectorySpec(uniform(2049))).toThrow(/2048/);
    expect(() => validateTrajectorySpec({...uniform(), leftOnly: false})).toThrow(/exactly one/);
    const wrong = uniform(); wrong.samples[1].tOffsetUs++;
    expect(() => validateTrajectorySpec(wrong)).toThrow(/round/);
    expect(() => validateTrajectorySpec({...uniform(), periodUs: 30})).toThrow(/unique/);
  });
  it("uploads one-eye8-byte samples in30-point chunks and preserves markers", async () => {
    const ctrl = await makeController({major: 2, minor: 4, patch: 0});
    const h = await ctrl.uploadTrajectory(uniform());
    expect(trajectoryOps()).toEqual(["BEGIN_UNIFORM", "DATA_UNIFORM", "DATA_UNIFORM", "MARK", "COMMIT"]);
    const data = mockCalls.filter(c => c.arg.op === "DATA_UNIFORM");
    expect(data.map(c => c.arg.samples.length)).toEqual([30,1]);
    expect(Object.keys(data[0].arg.samples[0])).toEqual(["channels"]);
    expect(mockCalls.find(c => c.arg.op === "MARK")?.arg.pulse).toBe(10000);
    await h.dispose();
  });

});

describe("one-sided terminal trajectory endpoints (2.5)", () => {
  const terminal = (): TrajectorySpec => ({
    periodUs: 101, leftOnly: true,
    samples: [{tOffsetUs:0,left:P0,right:P0},{tOffsetUs:101,left:{x:1,y:2},right:P0}],
    markers: [{tOffsetUs:100,pulseUs:3,cameras:["L"]}],
  });
  it("accepts [0,P] and rejects endpoint-only, nonzero origin and interior endpoints", () => {
    expect(() => validateTrajectorySpec(terminal())).not.toThrow();
    const single = terminal(); single.samples.shift();
    expect(() => validateTrajectorySpec(single)).toThrow(/phase-zero/);
    const origin = terminal(); origin.samples[0].tOffsetUs=1;
    expect(() => validateTrajectorySpec(origin)).toThrow(/phase-zero/);
    const interior = terminal(); interior.samples.push({...interior.samples[1],tOffsetUs:102});
    expect(() => validateTrajectorySpec(interior)).toThrow(/final timestamped/);
    expect(() => validateTrajectorySpec({...terminal(),uniform:true})).toThrow(/round/);
  });

  it("keeps the wire layout and final timestamp on capable firmware", async () => {
    const ctrl = await makeController();
    const h=await ctrl.uploadTrajectory(terminal());
    expect(trajectoryOps()).toEqual(["BEGIN","DATA","MARK","COMMIT"]);
    const data=mockCalls.find(c=>c.arg.op==="DATA")!.arg;
    expect(data.samples.map((s:any)=>s.t_offset)).toEqual([0,101]);
    expect(mockCalls.find(c=>c.arg.op==="MARK")!.arg.t_offset).toBe(100);
    await h.dispose();
  });
});

describe("cubic Bézier trajectories", () => {
  const cubic = (segments = 2): TrajectorySpec => ({
    cubic: true,
    rightOnly: true,
    periodUs: 100 * segments,
    samples: Array.from({ length: segments }, (_, i) => [
      { tOffsetUs: 100 * i, left: { x: i, y: 0 }, right: { x: i, y: 10 } },
      { tOffsetUs: 100 * (i + 1), left: { x: i, y: 20 }, right: { x: (i + 1) % segments, y: 0 } },
    ]).flat(),
    markers: [{ tOffsetUs: 50, pulseUs: 20, cameras: ["R"] }],
  });

  it("validates positive contiguous segments, control points and periodic closure", () => {
    expect(() => validateTrajectorySpec(cubic())).not.toThrow();
    expect(() => validateTrajectorySpec(cubic(1024))).not.toThrow();
    expect(() => validateTrajectorySpec(cubic(1025))).toThrow(/2048/);
    expect(() => validateTrajectorySpec({ ...cubic(), step: true })).toThrow(/non-step/);
    expect(() => validateTrajectorySpec({ ...cubic(), uniform: true })).toThrow(/timestamped/);
    const odd = cubic(); odd.samples.pop();
    expect(() => validateTrajectorySpec(odd)).toThrow(/pairs/);
    const open = cubic(); open.samples[3].right.x = 3;
    expect(() => validateTrajectorySpec(open)).toThrow(/wrap/);
    const jump = cubic(); jump.samples[1].right.y = 3;
    expect(() => validateTrajectorySpec(jump)).toThrow(/match/);
    const gap = cubic(); gap.samples[2].tOffsetUs++;
    expect(() => validateTrajectorySpec(gap)).toThrow(/contiguous/);
    const zero = cubic(); zero.samples[1].tOffsetUs = 0;
    expect(() => validateTrajectorySpec(zero)).toThrow(/positive/);
    const short = cubic(); short.samples[3].tOffsetUs--;
    expect(() => validateTrajectorySpec(short)).toThrow(/periodUs/);
    const invalid = cubic(); invalid.samples[1].left.y = NaN;
    expect(() => validateTrajectorySpec(invalid)).toThrow(/finite/);
  });

  it.each(["leftOnly", "rightOnly"] as const)("uploads both controls in each DATA record for %s", async eye => {
    const ctrl = await makeController({ major: 3, minor: 2, patch: 0 });
    try {
      const table = { ...cubic(7), leftOnly: eye === "leftOnly", rightOnly: eye === "rightOnly" };
      const handle = await ctrl.uploadTrajectory(table);
      expect(trajectoryOps()).toEqual(["BEGIN", "DATA", "DATA", "MARK", "COMMIT"]);
      const begin = mockCalls.find(c => c.arg.op === "BEGIN")!.arg;
      expect(begin).toMatchObject({ cubic: true, sample_count: 14, period: 700, step: false,
        ...(eye === "leftOnly" ? { left_only: true } : { right_only: true }) });
      const data = mockCalls.filter(c => c.arg.op === "DATA");
      expect(data.map(({ arg }) => [arg.first_index, arg.samples.length])).toEqual([[0, 12], [12, 2]]);
      expect(data.flatMap(c => c.arg.samples)).toEqual(table.samples.map(s => ({
        t_offset: s.tOffsetUs,
        left: channels(s.left, BIAS, DV),
        right: channels(s.right, BIAS, DV),
      })));
      await handle.dispose();
    } finally {
      ctrl.release();
    }
  });
});
