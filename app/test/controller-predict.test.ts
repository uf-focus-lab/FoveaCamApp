// Local volt prediction.
// `Controller.predictVolts` must reproduce the awaited `actuate()` ACK-readback
// math exactly (given the firmware echoes commanded channels — verify the
// echo assumption on hardware): the controller NODE's streaming path publishes
// this prediction as telemetry / mirror-history trajectory in place of the
// readback the fire-and-forget protocol has no response for.

import { describe, expect, it, vi } from "vitest";

vi.mock("core/Controller", async (importOriginal) => {
  const actual = await importOriginal<typeof import("core/Controller")>();
  class FakeDevice {
    connected = true;
    stats = {};
    constructor(_path: string) {
      void _path;
    }
    verifyVersion = vi.fn(async () => {});
    onPush = vi.fn();
    onClosed = vi.fn();
    release = vi.fn();
    fireAndForget = vi.fn();
    get = vi.fn(async () => ({ enabled: false, owner: 0, run: 0, lastDisarm: 0 }));
    // Echoes the commanded channels back, so the
    // readback decode and `predictVolts` must agree.
    set = vi.fn(async (prop: string, arg: { left?: number[]; right?: number[] }) => {
      if (prop === "Pose")
        return { left: arg.left, right: arg.right, complete_time: 0 };
      if (prop === "Bias") return 200;
      if (prop === "LPF") return 120;
      return true;
    });
  }
  const Protocol = {
    ...actual.Protocol,
    System: {
      State: "State", Enable: "Enable", Info: "Info", Version: "Version" },
    Config: { Log: "Log", LPF: "LPF", Bias: "Bias" },
    Command: {
      Pose: "Pose",
      Trigger: "Trigger",
      MirrorStream: "MirrorStream",
      Frame: "Frame",
    },
  };
  return { Device: FakeDevice, Protocol };
});
vi.mock("serialport", () => ({ SerialPort: { list: vi.fn(async () => []) } }));

import { Controller } from "@orchestrator/controller";
import { channels, volt2dac } from "@lib/controller-codec";

describe("Controller.predictVolts", () => {
  it("equals the awaited actuate() readback decode (firmware echoes channels)", async () => {
    const ctrl = new Controller({ path: "/dev/predict" } as never);
    await ctrl.ready;
    await ctrl.enable();
    const pos = { left: { x: 1.5, y: -2.3 }, right: { x: 0.7, y: 4.1 } };

    const readback = await ctrl.actuate(pos);
    const predicted = ctrl.predictVolts(pos);

    expect(predicted.left).toEqual({ x: readback.left.x, y: readback.left.y });
    expect(predicted.right).toEqual({ x: readback.right.x, y: readback.right.y });
    ctrl.release();
  });

  it("a silent pose write records the predicted position", async () => {
    const ctrl = new Controller({ path: "/dev/predict" } as never);
    await ctrl.ready;
    await ctrl.enable();
    const pose = {
      left: { x: 3, y: -1 },
      right: { x: -2, y: 4 },
    };
    const predicted = ctrl.predictVolts(pose);
    ctrl.updatePose(pose, true);
    expect(ctrl.pos.left).toEqual(predicted.left);
    expect(ctrl.pos.right).toEqual(predicted.right);
    ctrl.release();
  });
});

describe("controller codec", () => {
  it("refuses a non-finite voltage instead of writing a rail", () => {
    expect(() => volt2dac(Number.NaN)).toThrow(RangeError);
    expect(() => channels({ x: Number.NaN, y: 0 }, 100, 170)).toThrow(RangeError);
    expect(() => channels({ x: 0, y: Number.POSITIVE_INFINITY }, 100, 170)).toThrow(RangeError);
    expect(channels({ x: 0, y: 0 }, 100, 170)).toEqual([32767, 32767, 32767, 32767]);
  });
});
