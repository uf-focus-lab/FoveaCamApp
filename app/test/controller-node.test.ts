// Host pose ownership without serial I/O.
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ControllerNode,
  controllerNode,
  resetControllerNodeForTest,
} from "@orchestrator/controller-node";
import {
  buildTopology,
  resetTopologyStateForTest,
} from "@orchestrator/graph-topology";
import { mirrorHistory } from "@orchestrator/mirror-history";

import { makeFakeDevice, settle } from "./helpers/fake-device";

const pose = (x: number) => ({ left: { x, y: 0 }, right: { x: -x, y: 0 } });
const ORIGIN = pose(0);
let node: ControllerNode;

afterEach(() => {
  node?.dispose();
  resetControllerNodeForTest();
  resetTopologyStateForTest();
  mirrorHistory.clear();
});

describe("ControllerNode pose target", () => {
  it("commits only the newest pose after a held enable", async () => {
    node = new ControllerNode();
    const c = makeFakeDevice();
    c.holdEnable();
    node.bindController(c as never);
    const a = node.openPosition("a", { initial: ORIGIN });
    const b = node.openPosition("b", { initial: ORIGIN });
    a.update(pose(1));
    await settle();
    b.update(pose(2));
    expect(c.updatePose).not.toHaveBeenCalled();
    c.enables[0].resolve();
    await settle();
    expect(c.updatePose.mock.calls).toEqual([[pose(2), true]]);
    await a.close();
    expect(c.disable).not.toHaveBeenCalled();
    await b.close();
    expect(c.disable).toHaveBeenCalledOnce();
  });

  it("writes through the new controller after a swap", async () => {
    node = new ControllerNode();
    const a = makeFakeDevice();
    const b = makeFakeDevice();
    node.bindController(a as never);
    const input = node.openPosition("a", { initial: ORIGIN });
    input.update(pose(1));
    await settle();
    await node.unbindController();
    node.bindController(b as never);
    input.update(pose(2));
    await settle();
    expect(a.updatePose.mock.calls).toEqual([[pose(1), true]]);
    expect(b.updatePose.mock.calls).toEqual([[pose(2), true]]);
    await input.close();
  });

  it("rejects nonfinite commands before prediction or writing", async () => {
    node = new ControllerNode();
    const c = makeFakeDevice();
    node.bindController(c as never);
    const input = node.openPosition("a", { initial: ORIGIN });
    expect(input.update(pose(NaN))).toEqual(ORIGIN);
    expect(c.predictVolts).not.toHaveBeenCalled();
    expect(c.updatePose).not.toHaveBeenCalled();
    await input.close();
  });
});

describe("ControllerNode — graph wiring", () => {
  it("declares the `controller` node and registers/retires the input edge", async () => {
    resetTopologyStateForTest();
    const n = controllerNode(); // singleton (registers its wiring at creation)
    const input = n.openPosition("track", { from: "camera/X/kcf", initial: ORIGIN });

    let topo = buildTopology({ listPipes: () => [], workloads: () => ({}), now: () => 0 });
    expect(topo.nodes.find((x) => x.id === "controller")).toMatchObject({
      kind: "controller",
      transport: "native",
    });
    expect(topo.edges).toContainEqual(
      expect.objectContaining({ from: "camera/X/kcf", to: "controller", port: "track" }),
    );

    await input.close();
    topo = buildTopology({ listPipes: () => [], workloads: () => ({}), now: () => 0 });
    expect(topo.edges.find((e) => e.to === "controller" && e.port === "track")).toBeUndefined();
    resetControllerNodeForTest();
  });
});
