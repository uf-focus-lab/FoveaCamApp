import { describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => [] as unknown[][]);
vi.mock("@orchestrator/scale-pipe", () => ({
  createScalePipe: (...args: unknown[]) => {
    calls.push(args.slice(1));
    return { pipeId: args[2] };
  },
}));

import { createNeedleScale, createStripScale, matchNodeIds, matchWiring } from "@orchestrator/match-chain";

describe("match chain", () => {
  it("scales the strip up to twice the wide frame and each needle from its raw convert pipe", () => {
    calls.length = 0;
    createStripScale({} as never, "strip", { width: 640, height: 480 }, 0.25);
    const camera = { serial: "S1", getFeatureInt: (k: string) => (k === "Width" ? 1440 : 1080) };
    createNeedleScale({} as never, camera as never, "scope-needle", { width: 40, height: 30 });
    expect(calls).toEqual([
      ["strip", "strip/scale/match", { params: { ratio: 0.25 }, maxWidth: 1280, maxHeight: 960 }],
      ["camera/S1/convert", "camera/S1/convert/scale/scope-needle",
        { params: { dsize: { width: 40, height: 30 } }, maxWidth: 1440, maxHeight: 1080 }],
    ]);
  });

  it("wires each eye's needle and the shared strip into its match worker", () => {
    const ids = matchNodeIds("app");
    const wiring = matchWiring(ids, "win/app", { L: "nL", R: "nR" }, "strip");
    expect(wiring.nodes.map(n => [n.id, n.kind, n.owner, n.transport])).toEqual([
      [ids.L, "template-match", "win/app", "worker"],
      [ids.R, "template-match", "win/app", "worker"],
    ]);
    expect(wiring.edges.map(e => [e.from, e.to, e.port])).toEqual([
      ["nL", ids.L, "needle"], ["strip", ids.L, "haystack"],
      ["nR", ids.R, "needle"], ["strip", ids.R, "haystack"],
    ]);
  });
});
