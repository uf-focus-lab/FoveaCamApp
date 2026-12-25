// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// The sessions idled by force are exactly the ones that lease cameras or the mirrors.
import { describe, expect, it } from "vitest";
import { defineContract } from "@lib/orchestrator/protocol";
import { Hub, ServerSession } from "@orchestrator/runtime";

const contracts = import.meta.glob<Record<string, unknown>>("../modules/*/contract.ts", { eager: true });
const sources = import.meta.glob<string>("../modules/*/**/*.ts", { eager: true, query: "?raw", import: "default" });
const orchestrator = import.meta.glob<string>("../orchestrator/*.ts", { eager: true, query: "?raw", import: "default" });
const isContract = (value: unknown): value is { hardware?: true; commands: object; telemetry: object } =>
  typeof value === "object" && value !== null && "commands" in value && "telemetry" in value && "frames" in value;
const moduleOf = (file: string) => file.split("/")[2]!;
const code = (source: string) => source.replace(/\/\*[\s\S]*?\*\/|\/\/.*/g, "");

/** What hands out a lease: the registry's and the motion node's `acquire`, and every
 *  orchestrator function that calls one of those. */
function leaseFunctions(): string[] {
  const names = new Set(["acquire", "acquireMany"]);
  for (let before = 0; before !== names.size;) {
    before = names.size;
    const call = new RegExp(`\\b(?:${[...names].join("|")})(?:\\((?!\\))|[,)])`);
    for (const source of Object.values(orchestrator)) {
      for (const body of code(source).split(/^(?=(?:export )?(?:async )?function)/m).slice(1))
        if (call.test(body.slice(body.indexOf("{")).split(/^}/m)[0]!)) names.add(/function (\w+)/.exec(body)![1]!);
    }
  }
  return [...names];
}

describe("contracts that open hardware", () => {
  const leases = leaseFunctions();
  it("are found through every way to a lease", () => {
    expect(leases).toEqual(expect.arrayContaining(["acquire", "acquireMany", "matchTriple", "acquireTriple", "openTriple", "useMotionLease"]));
  });

  it("are flagged, and no others", () => {
    const call = new RegExp(`\\b(?:${leases.join("|")})(?:\\((?!\\))|[,)])|motionNode\\(\\)\\.acquire\\(`);
    const leasing = new Set(Object.entries(sources).filter(([, source]) => call.test(code(source))).map(([file]) => moduleOf(file)));
    const flagged = Object.entries(contracts)
      .filter(([, exports]) => Object.values(exports).some((value) => isContract(value) && value.hardware))
      .map(([file]) => moduleOf(file));
    expect(leasing.size).toBeGreaterThan(10);
    expect(flagged.sort()).toEqual([...leasing].sort());
  });

  it("make the hub's force-idle set", () => {
    const contract = defineContract({ state: {}, telemetry: {}, frames: [], commands: {} });
    const hub = new Hub();
    hub.add(new ServerSession("system", contract));
    const camera = hub.add(new ServerSession("camera", { ...contract, hardware: true }));
    expect(hub.hardwareSessions()).toEqual([camera]);
  });
});
