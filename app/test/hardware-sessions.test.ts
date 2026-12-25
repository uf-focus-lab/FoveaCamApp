// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// The sessions idled by force are exactly the ones whose contract opens cameras.
import { describe, expect, it } from "vitest";
import { defineContract } from "@lib/orchestrator/protocol";
import { Hub, ServerSession } from "@orchestrator/runtime";

const modules = import.meta.glob<Record<string, unknown>>("../modules/*/contract.ts", { eager: true });
const isContract = (value: unknown): value is { hardware?: true; commands: object; telemetry: object } =>
  typeof value === "object" && value !== null && "commands" in value && "telemetry" in value && "frames" in value;

describe("contracts that open cameras", () => {
  it("are flagged", () => {
    const flagged = Object.entries(modules)
      .filter(([, exports]) => Object.values(exports).some((value) => isContract(value) && value.hardware))
      .map(([file]) => file.split("/")[2]);
    expect(flagged.sort()).toEqual([
      "calibrate-distortion", "calibrate-drift", "calibrate-dynamics", "calibrate-extrinsic", "calibrate-intrinsic",
      "disparity-scope", "manage-cameras", "manual-control", "mirror-link", "multi-fovea", "single-capture", "split-tracking",
    ]);
  });

  it("make the hub's force-idle set", () => {
    const contract = defineContract({ state: {}, telemetry: {}, frames: [], commands: {} });
    const hub = new Hub();
    hub.add(new ServerSession("system", contract));
    const camera = hub.add(new ServerSession("camera", { ...contract, hardware: true }));
    expect(hub.hardwareSessions()).toEqual([camera]);
  });
});
