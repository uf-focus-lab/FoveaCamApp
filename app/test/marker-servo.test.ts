// Coverage for the marker servo's PID-node control core (marker-tracker.ts
// `startServo`) pushing setpoints through a motion lease:
//   (1) the PID2D velocity-form step (ki = kp, kp = kd = 0) reproduces
//       `pos += rel*kp`, and the no-marker branch the overshoot-guarded
//       return to origin; the setpoint is seeded once from the lease's pose;
//   (2) the override slot pins the output while held and resumes from the
//       released pose;
//   (3) each eye registers a `pid` node with detect→pid and pid→controller
//       edges; `stop()` retires them.

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Point2d } from "core/Geometry";
import type { Pos } from "@lib/eyes";
import type { MotionLease } from "@orchestrator/motion-node";

// core/* stubs (marker-tracker → @lib/marker imports these at module eval; the
// servo never calls any of them — they exist only to keep the addon out).
vi.mock("core/Vision", () => ({
  MarkerDetector: class {},
  Projector: class {},
  Mat: class {},
  cornerSubPix: vi.fn(),
  findHomography: vi.fn(),
  projectHomography: vi.fn(),
  gaussian: vi.fn(),
}));
vi.mock("core/Geometry", () => ({ area: vi.fn() }));
vi.mock("core/Regression", () => ({ default: class {}, RegressionConfig: class {} }));

import { startServo, type MarkerTracker } from "@orchestrator/marker-tracker";
import { onReport } from "@orchestrator/diagnostics";
import {
  buildTopology,
  resetTopologyStateForTest,
} from "@orchestrator/graph-topology";

// --- fakes -------------------------------------------------------------------

class FakeLease {
  pos: { left: Pos; right: Pos } = { left: { x: 0, y: 0 }, right: { x: 0, y: 0 } };
  sent: Array<{ eye: "L" | "R"; volts: Pos }> = [];
  poseAt() {
    const eye = (volts: Pos) => ({ d: { x: 0, y: 0 }, volts: { ...volts }, rate: { x: 0, y: 0 }, held: false, mirror: null });
    return { controllerUs: 0, left: eye(this.pos.left), right: eye(this.pos.right) };
  }
  rangeVolts = 0;
  refuseBeyond = Infinity;
  limits() {
    const lane = { rangeVolts: this.rangeVolts, slewVoltsPerMs: 8 };
    return this.rangeVolts ? { L: lane, R: lane } : null;
  }
  follow(eye: "L" | "R", target: { volts: Pos }) {
    if (Math.abs(target.volts.x) > this.refuseBeyond || Math.abs(target.volts.y) > this.refuseBeyond)
      throw Object.assign(new Error("follow refused: Range"), { code: "Range", lane: eye });
    this.sent.push({ eye, volts: { ...target.volts } });
    this.pos[eye === "L" ? "left" : "right"] = { ...target.volts };
  }
  last(eye: "L" | "R" = "L") {
    return [...this.sent].reverse().find(s => s.eye === eye)?.volts;
  }
}

interface FakeTracker {
  serial: string;
  rel: Point2d | null;
  centerRelative: Point2d | null;
  onDetection(fn: () => void): () => void;
  fire(): void;
  stop(): void;
}

function fakeTracker(serial: string): FakeTracker {
  const handlers = new Set<() => void>();
  const t: FakeTracker = {
    serial,
    rel: null,
    get centerRelative() {
      return t.rel;
    },
    onDetection(fn) {
      handlers.add(fn);
      return () => handlers.delete(fn);
    },
    fire() {
      for (const h of [...handlers]) h();
    },
    stop() {},
  };
  return t;
}

const asTracker = (t: FakeTracker): MarkerTracker => t as unknown as MarkerTracker;
const settle = () => Promise.resolve();

let fake: FakeLease;
let motion: MotionLease;

beforeEach(() => {
  resetTopologyStateForTest();
  fake = new FakeLease();
  motion = fake as unknown as MotionLease;
});

// --- (1) numeric equivalence -------------------------------------------------

describe("marker servo — numeric equivalence with the original proportional update", () => {
  it("marker branch reproduces `pos += rel*kp` (default kp=16) across a sequence", async () => {
    fake.pos.left = { x: 1, y: 2 }; // seeds the servo's re-base on the first tick
    const L = fakeTracker("SER-L");
    const servo = startServo(asTracker(L), undefined, { motion }); // kp defaults to 16.0

    L.rel = { x: 0.1, y: -0.2 };
    L.fire();
    await settle();
    // base {1,2} + rel*16 = {2.6, -1.2}
    expect(fake.last("L")!.x).toBeCloseTo(2.6, 10);
    expect(fake.last("L")!.y).toBeCloseTo(-1.2, 10);
    expect(fake.last("R")).toBeUndefined();

    L.rel = { x: 0.05, y: 0.05 };
    L.fire();
    await settle();
    // base is now the sent {2.6,-1.2} + rel*16 = {3.4, -0.4}
    expect(fake.last("L")!.x).toBeCloseTo(3.4, 10);
    expect(fake.last("L")!.y).toBeCloseTo(-0.4, 10);

    servo.stop();
  });

  it("no-marker branch reproduces the overshoot-guarded backToCenter return", async () => {
    fake.pos.left = { x: 5, y: -3 };
    const L = fakeTracker("SER-L");
    // kp=2 so the return step is a PARTIAL move (doesn't reach origin in one tick).
    const servo = startServo(asTracker(L), undefined, {
      motion,
      kp: 2,
      originLeft: () => ({ x: 0, y: 0 }),
    });

    L.rel = null; // marker not visible → walk back toward origin
    L.fire();
    await settle();
    // x: 5 + backToCenter(5,2) = 5 - 2 = 3 ; y: -3 + backToCenter(-3,2) = -3 + 2 = -1
    expect(fake.last("L")!.x).toBeCloseTo(3, 10);
    expect(fake.last("L")!.y).toBeCloseTo(-1, 10);

    servo.stop();
  });

  it("reports the first refusal of a run without a session handler", async () => {
    fake.refuseBeyond = 1;
    const seen: string[] = [];
    onReport((scope, message) => scope === "marker-servo" && seen.push(message));
    const L = fakeTracker("SER-L");
    const servo = startServo(asTracker(L), undefined, { motion });
    L.rel = { x: 0.1, y: 0 };
    for (let i = 0; i < 5; i++) {
      L.fire();
      await settle();
    }
    expect(seen).toHaveLength(1);
    servo.stop();
  });
});

describe("marker servo — own angles", () => {
  it("seeds from the pose angles, steps by kp of the angular error and follows angles", async () => {
    const sent: Array<{ eye: string; target: Record<string, Pos> }> = [];
    const eye = (angles: Pos) => ({ d: { x: 0, y: 0 }, volts: { x: 99, y: 99 }, angles, rate: { x: 0, y: 0 }, held: false, mirror: null });
    const lease = {
      poseAt: () => ({ controllerUs: 0, left: eye({ x: 0.1, y: -0.05 }), right: null }),
      follow: (e: string, target: Record<string, Pos>) => sent.push({ eye: e, target }),
    } as unknown as MotionLease;
    const L = fakeTracker("SER-L");
    const error = vi.fn((_side: string, _tracker: MarkerTracker, _at: Pos) => ({ x: 0.02, y: -0.01 }));
    const servo = startServo(asTracker(L), undefined, { motion: lease, space: "angles", error, kp: 0.5 });

    L.rel = { x: 0.4, y: 0.4 };
    L.fire();
    await settle();
    expect(error).toHaveBeenLastCalledWith("left", L, { x: 0.1, y: -0.05 });
    const next = sent.at(-1)!;
    expect(next.eye).toBe("L");
    expect(Object.keys(next.target)).toEqual(["angles"]);
    expect(next.target.angles!.x).toBeCloseTo(0.11, 12);
    expect(next.target.angles!.y).toBeCloseTo(-0.055, 12);

    servo.stop();
  });

  it("returns toward the origin by kp of the remaining angle without a target", async () => {
    const sent: Pos[] = [];
    const eye = (angles: Pos) => ({ d: { x: 0, y: 0 }, volts: { x: 0, y: 0 }, angles, rate: { x: 0, y: 0 }, held: false, mirror: null });
    const lease = {
      poseAt: () => ({ controllerUs: 0, left: eye({ x: 0.2, y: -0.1 }), right: null }),
      follow: (_e: string, target: { angles: Pos }) => sent.push(target.angles),
    } as unknown as MotionLease;
    const L = fakeTracker("SER-L");
    const servo = startServo(asTracker(L), undefined, {
      motion: lease, space: "angles", error: () => null, kp: 0.25, originLeft: () => ({ x: 0, y: 0 }),
    });
    L.fire();
    await settle();
    expect(sent.at(-1)!.x).toBeCloseTo(0.15, 12);
    expect(sent.at(-1)!.y).toBeCloseTo(-0.075, 12);
    servo.stop();
  });

  it("refuses an angle servo without an angular error", () => {
    expect(() => startServo(undefined, undefined, { motion, space: "angles" })).toThrow();
  });
});

// --- (2) override semantics through the servo --------------------------------

describe("marker servo — override slot (held pins output, release resumes from pose)", () => {
  it("while held: skips the control law and pins the output; on release: resumes from the released pose", async () => {
    fake.pos.left = { x: 0, y: 0 };
    const L = fakeTracker("SER-L");
    const servo = startServo(asTracker(L), undefined, {
      motion,
      originLeft: () => ({ x: 0, y: 0 }),
    });

    // Engage the override slot directly (the path the module's `pidOverride`
    // command drives via `applyPidOverride`): the marker is visible but must be
    // IGNORED while overridden.
    servo.override.left!.engage({ x: 7, y: 8 });
    L.rel = { x: 0.1, y: 0.1 };
    L.fire();
    await settle();
    expect(fake.last("L")!).toEqual({ x: 7, y: 8 }); // pinned, control fn skipped
    expect(servo.override.left!.engaged).toBe(true);

    // Still held, marker jumps — output stays pinned (control law not run).
    L.rel = { x: 0.5, y: 0.5 };
    L.fire();
    await settle();
    expect(fake.last("L")!).toEqual({ x: 7, y: 8 });

    // Release: resume from the released pose {7,8}, NOT a snap toward origin.
    servo.override.left!.release();
    L.rel = { x: 0.1, y: 0.1 };
    L.fire();
    await settle();
    expect(servo.override.left!.engaged).toBe(false);
    // base = applied {7,8} + rel*16 = {8.6, 9.6} (would be ~{1.6,1.6} on a snap)
    expect(fake.last("L")!.x).toBeCloseTo(8.6, 10);
    expect(fake.last("L")!.y).toBeCloseTo(9.6, 10);

    servo.stop();
  });

  it("overriding ONE eye pins it while the other keeps servoing (per-eye grain)", async () => {
    fake.pos.left = { x: 0, y: 0 };
    fake.pos.right = { x: 0, y: 0 };
    const L = fakeTracker("SER-L");
    const R = fakeTracker("SER-R");
    const servo = startServo(asTracker(L), asTracker(R), { motion });

    servo.override.left!.engage({ x: 3, y: 3 }); // left pinned
    L.rel = { x: 0.9, y: 0.9 };
    R.rel = { x: 0.2, y: 0.2 };
    L.fire();
    R.fire();
    await settle();
    // left held at the override; right still servos `pos += rel*16`.
    expect(fake.pos.left).toEqual({ x: 3, y: 3 });
    expect(fake.pos.right.x).toBeCloseTo(3.2, 10);
    expect(fake.pos.right.y).toBeCloseTo(3.2, 10);
    expect(servo.override.left!.engaged).toBe(true);
    expect(servo.override.right!.engaged).toBe(false);

    servo.stop();
  });

  it("reports the first refusal of a run without a session handler", async () => {
    fake.refuseBeyond = 1;
    const seen: string[] = [];
    onReport((scope, message) => scope === "marker-servo" && seen.push(message));
    const L = fakeTracker("SER-L");
    const servo = startServo(asTracker(L), undefined, { motion });
    L.rel = { x: 0.1, y: 0 };
    for (let i = 0; i < 5; i++) {
      L.fire();
      await settle();
    }
    expect(seen).toHaveLength(1);
    servo.stop();
  });
});

// --- (3) graph wiring registration -------------------------------------------

describe("marker servo — PID node graph wiring", () => {
  it("registers a `pid` node + detect→pid and pid→controller edges per eye", () => {
    const L = fakeTracker("SER-L");
    const R = fakeTracker("SER-R");
    const servo = startServo(asTracker(L), asTracker(R), { motion, owner: "cal-x" });

    const topo = buildTopology({ listPipes: () => [], workloads: () => ({}), now: () => 0 });
    for (const side of ["left", "right"] as const) {
      const id = `win/cal-x/pid/${side}`;
      expect(topo.nodes.find((n) => n.id === id)).toMatchObject({
        kind: "pid",
        owner: "win/cal-x",
        transport: "native",
      });
    }
    expect(topo.edges).toContainEqual(
      expect.objectContaining({ from: "camera/SER-L/detect", to: "win/cal-x/pid/left", port: "marker" }),
    );
    expect(topo.edges).toContainEqual(
      expect.objectContaining({ from: "camera/SER-R/detect", to: "win/cal-x/pid/right", port: "marker" }),
    );
    expect(topo.edges).toContainEqual(
      expect.objectContaining({ from: "win/cal-x/pid/left", to: "controller", port: "left" }),
    );
    expect(topo.edges).toContainEqual(
      expect.objectContaining({ from: "win/cal-x/pid/right", to: "controller", port: "right" }),
    );

    servo.stop();
  });

  it("exposes per-eye node + override handles (null for an absent eye) and retires wiring on stop()", () => {
    const L = fakeTracker("SER-L");
    const servo = startServo(asTracker(L), undefined, { motion, owner: "cal-y" });

    expect(servo.nodes.left).not.toBeNull();
    expect(servo.nodes.right).toBeNull();
    expect(servo.override.right).toBeNull();
    // The exposed override slot IS the node's own slot (what the follow-up drives).
    expect(servo.override.left).toBe(servo.nodes.left!.override);

    servo.stop();
    const topo = buildTopology({ listPipes: () => [], workloads: () => ({}), now: () => 0 });
    expect(topo.nodes.find((n) => n.id === "win/cal-y/pid/left")).toBeUndefined();
  });
});

// --- (4) range ---------------------------------------------------------------

describe("marker servo — range", () => {
  it("stops a volts setpoint at the lane's range", async () => {
    fake.rangeVolts = 2;
    const L = fakeTracker("SER-L");
    const servo = startServo(asTracker(L), undefined, { motion });
    L.rel = { x: 0.1, y: -0.1 };
    for (let i = 0; i < 5; i++) {
      L.fire();
      await settle();
    }
    expect(fake.last("L")).toEqual({ x: 2, y: -2 });
    servo.stop();
  });

  it("keeps the last accepted setpoint through refusals and hands each to the session", async () => {
    fake.refuseBeyond = 2.5;
    const L = fakeTracker("SER-L");
    const refusals: Array<string | null> = [];
    const servo = startServo(asTracker(L), undefined, {
      motion,
      onRefusal: (eye, error) => refusals.push(error === null ? null : `${eye}:${(error as { code: string }).code}`),
    });
    L.rel = { x: 0.1, y: 0 };
    for (let i = 0; i < 4; i++) {
      L.fire();
      await settle();
    }
    expect(fake.last("L")!.x).toBeCloseTo(1.6, 10);
    expect(fake.sent).toHaveLength(1);
    L.rel = { x: -0.1, y: 0 };
    L.fire();
    await settle();
    // From the accepted 1.6, not a wound-up 3.2 or 4.8.
    expect(fake.last("L")!.x).toBeCloseTo(0, 10);
    expect(refusals).toEqual(["L:Range", "L:Range", "L:Range", null]);
    servo.stop();
  });

  it("reports the first refusal of a run without a session handler", async () => {
    fake.refuseBeyond = 1;
    const seen: string[] = [];
    onReport((scope, message) => scope === "marker-servo" && seen.push(message));
    const L = fakeTracker("SER-L");
    const servo = startServo(asTracker(L), undefined, { motion });
    L.rel = { x: 0.1, y: 0 };
    for (let i = 0; i < 5; i++) {
      L.fire();
      await settle();
    }
    expect(seen).toHaveLength(1);
    servo.stop();
  });
});
