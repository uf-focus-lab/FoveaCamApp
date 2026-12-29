import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { agentContracts } from "@lib/agent/contracts";

const bySession = new Map(Object.entries(agentContracts()));

describe("agent contract generation", () => {
  it("keys one entry per session name", () => {
    for (const [name, contract] of bySession) expect(contract.session).toBe(name);
    for (const name of ["system", "controller", "multi-fovea", "calibrate-dynamics", "manual-control", "liveview"])
      expect(bySession.has(name)).toBe(true);
  });

  it("has an entry for every session, whatever defines it", () => {
    const root = join(__dirname, "..");
    const defined = ["modules", "orchestrator"].flatMap((dir) =>
      readdirSync(join(root, dir), { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith(".ts")).flatMap((name) =>
        [...readFileSync(join(root, dir, name), "utf8").matchAll(/\bdefine\w+\(\s*"([\w-]+)",\s*\w+/g)].map(([, session]) => session!)));
    expect(defined).toContain("disparity-scope");
    expect([...bySession.keys()].sort()).toEqual(defined.sort());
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
