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
  follow(eye: "L" | "R", target: { volts: Pos }) {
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
