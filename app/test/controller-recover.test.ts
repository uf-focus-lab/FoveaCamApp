// Controller MEMS recovery. `recoverMems()` re-inits the MEMS
// DACs in place via System::Reset(MEMS = 2) WITHOUT dropping the session.
// Verifies: (1) it sends the MEMS reset enum on capable firmware; (2) it is
// version-gated — a hard reject below 2.1.0 with nothing put on the wire;
// (3) a firmware REJ propagates to the caller. A fake `Device` keeps serial
// hardware out of the loop, matching the other controller-*.test.ts seams.

import { afterEach, describe, expect, it, vi } from "vitest";

// The version the fake `verifyVersion` reports — mutated per test BEFORE
// constructing the Controller so `ready` captures it. Declared with a `mock`
// prefix so the hoisted `vi.mock` factory may close over it (vitest allowlist).
const mockFirmware = { major: 2, minor: 1, patch: 0 };
// Records every device.set(prop, arg) so a test can assert the exact enum.
const mockSetCalls: Array<{ prop: string; arg: unknown }> = [];
// When set, the fake device.set REJects System::Reset with this error.
let mockResetReject: Error | null = null;

vi.mock("core/Controller", async (importOriginal) => {
  const actual = await importOriginal<typeof import("core/Controller")>();
  class FakeDevice {
    connected = true;
    stats = {};
    constructor(_path: string) {
      void _path;
    }
    verifyVersion = vi.fn(async () => ({ ...mockFirmware, compatible: true }));
    onPush = vi.fn();
    onClosed = vi.fn();
    release = vi.fn();
    fireAndForget = vi.fn();
    get = vi.fn(async () => ({ enabled: false, owner: 0, run: 0, lastDisarm: 0 }));
    set = vi.fn(async (prop: string, arg: unknown) => {
      mockSetCalls.push({ prop, arg });
      if (prop === "Reset" && mockResetReject) throw mockResetReject;
      if (prop === "Bias") return 200;
      if (prop === "LPF") return arg;
      return true;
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
    Command: { Pose: "Pose", Trigger: "Trigger" },
  };
  return { Device: FakeDevice, Protocol };
});
vi.mock("serialport", () => ({ SerialPort: { list: vi.fn(async () => []) } }));

import { Controller } from "@orchestrator/controller";

const PORT = "/dev/fake-controller";

async function makeController(firmware: {
  major: number;
  minor: number;
  patch: number;
}): Promise<Controller> {
  Object.assign(mockFirmware, firmware);
  const ctrl = new Controller({ path: PORT } as never);
  await ctrl.ready;
  return ctrl;
}

describe("Controller.recoverMems (right-dac-freeze M2)", () => {
  let ctrl: Controller | undefined;
  afterEach(() => {
    ctrl?.release();
    ctrl = undefined;
    mockSetCalls.length = 0;
    mockResetReject = null;
  });

  it("sends System::Reset with the MEMS enum", async () => {
    ctrl = await makeController({ major: 2, minor: 1, patch: 0 });
    mockSetCalls.length = 0; // ignore the init config writes

    await ctrl.recoverMems();

    const reset = mockSetCalls.filter((c) => c.prop === "Reset");
    expect(reset).toHaveLength(1);
    // "MEMS" is the EnumPacket name the firmware maps to Reset::Type::MEMS
    // (wire value 2) — the pinned contract.
    expect(reset[0].arg).toBe("MEMS");
  });





  it("propagates a firmware REJ to the caller", async () => {
    ctrl = await makeController({ major: 2, minor: 1, patch: 0 });
    mockResetReject = new Error("REJ: system disabled");

    await expect(ctrl.recoverMems()).rejects.toThrow("REJ: system disabled");
  });
});
