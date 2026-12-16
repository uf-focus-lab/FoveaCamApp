import { describe, expect, it } from "vitest";
import { agentContracts } from "@lib/agent/contracts";

const bySession = new Map(Object.entries(agentContracts()));

describe("agent contract generation", () => {
  it("keys one entry per session name", () => {
    for (const [name, contract] of bySession) expect(contract.session).toBe(name);
    for (const name of ["system", "controller", "multi-fovea", "calibrate-dynamics", "manual-control", "liveview"])
      expect(bySession.has(name)).toBe(true);
  });

  it("types bare cmd() as a null argument", () => {
    const controller = bySession.get("controller")!;
    for (const name of ["enable", "disable", "disconnect"])
      expect(controller.commands[name]?.argument).toEqual({ type: "null" });
    expect(bySession.get("manual-control")!.commands.stopRecording.argument).toEqual({ type: "null" });
  });

  it("types mapped-type state properties", () => {
    const serials = bySession.get("manual-control")!.state.serials;
    expect(serials.writable).toBe(true);
    expect(serials.schema).toMatchObject({ type: "object", properties: { L: { anyOf: expect.any(Array) } } });
  });

});
