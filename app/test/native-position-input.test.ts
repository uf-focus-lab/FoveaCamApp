import { afterEach, describe, expect, it, vi } from "vitest";
import { ControllerNode } from "@orchestrator/controller-node";
import { makeFakeDevice, settle } from "./helpers/fake-device";

const ORIGIN = { left: { x: 0, y: 0 }, right: { x: 0, y: 0 } };
let node: ControllerNode;

afterEach(() => node?.dispose());

describe("native pose input", () => {
  it("attaches when a controller binds and releases the sink on unbind", async () => {
    node = new ControllerNode();
    const onAttach = vi.fn();
    const onDetach = vi.fn();
    const native = node.openNativePosition("native", { initial: ORIGIN, onAttach, onDetach });
    expect(native.sink).toBeNull();
    const c = makeFakeDevice();
    node.bindController(c as never);
    await settle();
    expect(onAttach).toHaveBeenCalledWith(c.sinks[0].sink);
    expect(native.sink).toBe(c.sinks[0].sink);
    await node.unbindController();
    expect(onDetach).toHaveBeenCalledOnce();
    expect(native.sink).toBeNull();
    expect(c.sinks[0].sink.released).toBe(true);
    await native.close();
  });

  it("suppresses the JS fallback while native attaches, then lets it resume", async () => {
    node = new ControllerNode();
    const c = makeFakeDevice();
    node.bindController(c as never);
    const input = node.openPosition("fallback", { initial: ORIGIN });
    const native = node.openNativePosition("native", { initial: ORIGIN, onAttach() {}, onDetach() {} });
    input.update(ORIGIN);
    await settle();
    expect(c.updatePose).not.toHaveBeenCalled();
    await native.close();
    input.update(ORIGIN);
    await settle();
    expect(c.updatePose).toHaveBeenCalledOnce();
    await input.close();
  });
});
