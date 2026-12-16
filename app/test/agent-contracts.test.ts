// The checked-in Agent contract metadata is a build product of the real
// contract types; these tests regenerate it in memory.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
// @ts-expect-error -- plain ESM script without declarations
import { generateAgentContracts, outputPath } from "../scripts/generate-agent-contracts.mjs";
import type { AgentContractMetadata } from "@lib/agent/types";

const text: string = generateAgentContracts();
const generated: AgentContractMetadata[] = JSON.parse(text.slice(text.indexOf("= ") + 2, text.lastIndexOf(";")));
const bySession = new Map(generated.map((m) => [m.session, m]));

describe("agent contract generation", () => {
  it("keys one entry per session name", () => {
    expect(bySession.size).toBe(generated.length);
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

  it("matches the checked-in generated file", () => {
    const fresh = readFileSync(outputPath, "utf8") === text;
    expect(fresh, "stale: run node scripts/generate-agent-contracts.mjs").toBe(true);
  });
});
