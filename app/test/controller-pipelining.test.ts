// Controller request PIPELINING at the JS layer (docs/spec/controller/serial-protocol.md
// #pipelining): nothing in `Controller` waits for one request's ACK before
// writing the next. A fake `Device` whose awaited requests stay UNANSWERED
// until the test releases them proves (1) the connect-time config sequence
// is written back-to-back in wire order, (2) a fire-and-forget stream update
// goes out while awaited requests are still pending, (3) a latest-wins drop
// never throws into the hot path and re-arms the dedupe, and (4) the stream
// min-interval is a live per-controller tunable shared with native sinks.

import { describe, expect, it, vi } from "vitest";

type Call = { method: "get" | "set" | "fireAndForget"; prop: string; arg?: unknown };

const h = vi.hoisted(() => {
  const calls: Call[] = [];
  const parked: Array<() => void> = [];
  const sinkGovernor: unknown[] = [];
  const ff = { failNext: false };
  return { calls, parked, sinkGovernor, ff, lpfAck: 120, enabledAtConnect: false };
});

vi.mock("core/Controller", async (importOriginal) => {
  const actual = await importOriginal<typeof import("core/Controller")>();
  class FakeDevice {
    connected = true;
    stats = {};
    constructor(_path: string) {
      void _path;
    }
    verifyVersion = vi.fn(async () => ({ major: 3, minor: 0, patch: 0, compatible: true }));
    onPush = vi.fn();
    onClosed = vi.fn();
    release = vi.fn();
    fireAndForget = vi.fn((prop: string, arg: unknown) => {
      if (h.ff.failNext) {
        h.ff.failNext = false;
        throw new Error("Failed to write to serial port: Resource temporarily unavailable");
      }
      h.calls.push({ method: "fireAndForget", prop, arg });
    });
    get = vi.fn((prop: string) => {
      if (prop === "State") return Promise.resolve({ enabled: h.enabledAtConnect, owner: 0, run: 0, lastDisarm: 0 });
      h.calls.push({ method: "get", prop });
      return new Promise((resolve) => h.parked.push(() => resolve(Object(1n))));
    });
    set = vi.fn((prop: string, arg: unknown) => {
      h.calls.push({ method: "set", prop, arg });
      // Awaited requests stay unanswered until the test releases them —
      // anything that serialised on an ACK would stall right here.
      return new Promise((resolve) =>
        h.parked.push(() => resolve(prop === "LPF" ? Object(h.lpfAck) : arg)),
      );
    });
  }
  const Protocol = {
    ...actual.Protocol,
    System: {
      State: "State", Enable: "Enable", Info: "Info", Version: "Version", Timestamp: "Timestamp" },
    Config: { Log: "Log", LPF: "LPF", Bias: "Bias" },
    Command: { Pose: "Pose", Trigger: "Trigger", MirrorStream: "MirrorStream", Frame: "Frame" },
  };
  const createMirrorSink = vi.fn(() => ({
    setGovernor: (p: unknown) => h.sinkGovernor.push(p),
    release: vi.fn(),
  }));
  return { Device: FakeDevice, Protocol, createMirrorSink };
});
vi.mock("serialport", () => ({ SerialPort: { list: vi.fn(async () => []) } }));

import {
  Controller,
  STREAM_MIN_UPDATE_INTERVAL_MS,
  StreamUpdateGate,
} from "@orchestrator/controller";

const flush = () => new Promise((r) => setTimeout(r, 0));
const releaseAll = async () => {
  do {
    while (h.parked.length) h.parked.shift()!();
    await flush();
  } while (h.parked.length);
};
const pose = (x: number) => ({ left: { x, y: 0 }, right: { x: 0, y: 0 } });

describe("Controller request pipelining", () => {
  it("disarms an already-enabled MCU before writing configuration in one burst", async () => {
    h.calls.length = 0;
    h.enabledAtConnect = true;
    const ctrl = new Controller({ path: "/dev/fake-pipelining" } as never);
    try {
      await flush();
      const sent = () => h.calls.filter(c => c.method === "set").map(c => c.prop);
      expect(ctrl.enabled).toBe(true);
      expect(sent()).toEqual(["Enable"]);
      expect(h.parked).toHaveLength(1);
      h.parked.shift()!();
      await flush();
      expect(sent()).toEqual(["Enable", "Bias", "LPF", "Log"]);
      expect(h.calls.find(c => c.prop === "LPF")?.arg).toBe(120);
      expect(h.parked).toHaveLength(3);
      await releaseAll();
      await ctrl.ready;
      expect(ctrl.enabled).toBe(false);
    } finally {
      ctrl.release();
      h.enabledAtConnect = false;
    }
  });

  it("fails startup on an LPF acknowledgement mismatch", async () => {
    const ctrl = new Controller({ path: "/dev/fake-wrong-lpf" } as never);
    await flush();
    const rejected = expect(ctrl.ready).rejects.toThrow("did not confirm");
    h.lpfAck = 250;
    await releaseAll();
    h.lpfAck = 120;
    await rejected;
    ctrl.release();
  });

  it("blocks off-baseline and energized LPF writes before reaching the wire", async () => {
    const ctrl = new Controller({ path: "/dev/fake-lpf" } as never);
    await flush();
    await releaseAll();
    await ctrl.ready;
    h.calls.length = 0;
    await expect(ctrl.setLPF(250)).rejects.toThrow("120 Hz");
    const pending = ctrl.enable();
    await expect(ctrl.setLPF(120)).rejects.toThrow("Disable");
    await releaseAll();
    await pending;
    await expect(ctrl.setLPF(120)).rejects.toThrow("Disable");
    expect(h.calls.map(c => c.prop)).toEqual(["Enable"]);
    ctrl.release();
  });

  it("sends a fire-and-forget update while awaited requests are unanswered", async () => {
    const ctrl = new Controller({ path: "/dev/fake-pipelining-2" } as never);
    await flush();
    await releaseAll();
    await ctrl.ready;
    ctrl.streamMinIntervalMs = 0; // no interval gating for this probe
    const on = ctrl.enable();
    await releaseAll();
    await on;
    h.calls.length = 0;
    // Two awaited requests left PENDING (no ACK yet)...
    const pendingA = ctrl.readTimestamp();
    const pendingB = ctrl.setLogLevel("INFO");
    // ...and the stream update still goes straight out.
    ctrl.updatePose(pose(1));
    expect(h.calls.map((c) => c.method)).toEqual(["get", "set", "fireAndForget"]);
    await releaseAll();
    await Promise.all([pendingA, pendingB]);
    ctrl.release();
  });

  it("a latest-wins drop never throws into the caller and the pose is re-sent", async () => {
    const ctrl = new Controller({ path: "/dev/fake-pipelining-4" } as never);
    await flush();
    await releaseAll();
    await ctrl.ready;
    ctrl.streamMinIntervalMs = 0;
    const on = ctrl.enable();
    await releaseAll();
    await on;
    h.calls.length = 0;
    h.ff.failNext = true; // the kernel queue is full for this one write
    expect(() => ctrl.updatePose(pose(7))).not.toThrow();
    expect(h.calls).toEqual([]);
    // The SAME resting pose is re-sent on the next push (dedupe re-armed).
    ctrl.updatePose(pose(7));
    expect(h.calls.map((c) => c.method)).toEqual(["fireAndForget"]);
    ctrl.updatePose(pose(7)); // ...and dedupes normally once it landed
    expect(h.calls.length).toBe(1);
    ctrl.release();
  });

  it("streamMinIntervalMs is a live tunable, shared with native sinks", async () => {
    expect(STREAM_MIN_UPDATE_INTERVAL_MS).toBeLessThan(1); // re-derived sub-ms floor
    let interval = 5;
    const gate = new StreamUpdateGate(pose(0), () => interval, 0);
    expect(gate.accept(pose(1), 4)).toBe(false);
    interval = 1; // a live retune applies to the very next accept
    expect(gate.accept(pose(1), 4)).toBe(true);

    const ctrl = new Controller({ path: "/dev/fake-pipelining-3" } as never);
    await flush();
    await releaseAll();
    await ctrl.ready;
    ctrl.streamMinIntervalMs = 0.5;
    h.sinkGovernor.length = 0;
    const on = ctrl.enable();
    await releaseAll();
    await on;
    const handle = ctrl.createNativeMirrorSink(pose(0));
    await releaseAll();
    await handle;
    expect(h.sinkGovernor).toEqual([{ minIntervalUs: 500 }]);
    ctrl.release();
  });
});
