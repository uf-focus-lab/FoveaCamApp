import { afterEach, expect, it } from "vitest";
import { applyGraph, graphReport, memoryGraph, ownGraph, setGraph } from "@orchestrator/graph";
import { cameraNodes, cropNode } from "@orchestrator/graph-nodes";
import { matchNodeIds, matchNodes, setMatchScales } from "@orchestrator/match-chain";
import { nodeId } from "@lib/orchestrator/graph-contract";

const camera = (serial: string) => ({ serial, getFeatureInt: (k: string) => (k === "Width" ? 1440 : 1080) });
const triple = { leases: { L: { camera: camera("SL") }, R: { camera: camera("SR") }, C: { camera: camera("SC") } } } as never;
const wide = { width: 640, height: 480 }, strip = nodeId.slice("SC", "strip");
const chain = { app: "app", strip, needle: "needle" };
const sources = {
  ...cameraNodes(camera("SL") as never), ...cameraNodes(camera("SR") as never), ...cameraNodes(camera("SC") as never),
  [strip]: cropNode(nodeId.convert("SC"), wide, { x: 0, y: 0, ...wide }),
};
const row = (id: string) => graphReport().find((r) => r.id === id)!;

afterEach(() => setGraph(memoryGraph()));

it("scales the strip up to twice the wide frame and each needle from its raw convert pipe", () => {
  const { nodes } = matchNodes(chain, triple, wide, { ratio: 0.25, dsize: { width: 40, height: 30 } });
  expect(nodes[nodeId.scale(strip, "match")]).toMatchObject({ inputs: [strip], params: { ratio: 0.25 }, output: { maxBytes: 1280 * 960 * 4 } });
  expect(nodes[nodeId.scale(nodeId.convert("SL"), "needle")]).toMatchObject({
    inputs: ["camera/SL/convert"], params: { dsize: { width: 40, height: 30 } }, output: { maxBytes: 1440 * 1080 * 4 },
  });
});

it("feeds each eye's needle and the shared strip to its match worker, and retunes them in place", () => {
  const ids = matchNodeIds("app");
  const { nodes, services, holds } = matchNodes(chain, triple, wide, { ratio: 0.25, dsize: { width: 40, height: 30 } });
  const graph = ownGraph({ defer: () => {} }, "app");
  graph.apply({ nodes: { ...sources, ...nodes }, services, holds });
  for (const eye of ["L", "R"] as const)
    expect(row(ids[eye]).inputs.map(({ from, port }) => [from, port])).toEqual([
      [nodeId.scale(nodeId.convert(`S${eye}`), "needle"), "needle"], [nodeId.scale(strip, "match"), "haystack"],
    ]);
  const { epoch } = row(nodeId.scale(strip, "match"));
  setMatchScales(graph, chain, triple, { ratio: 0.5, dsize: { width: 80, height: 60 } });
  expect(row(nodeId.scale(strip, "match")).epoch).toBe(epoch);
  applyGraph("app", {});
  expect(graphReport()).toEqual([]);
});
