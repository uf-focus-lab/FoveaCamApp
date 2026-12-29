// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { h } from "vue";
import { expect, it, vi } from "vitest";
import FrameView from "@src/components/FrameView.vue";
import { mount, type Node } from "./helpers/render-tree";

function press(target: Node) {
  let stopped = false;
  const event = { stopPropagation: () => { stopped = true; } };
  for (let at: Node | null = target; at && !stopped; at = at.parent) at.props.onClick?.(event);
}

it("the fullscreen button of a picture in a record chip does not press the chip", async () => {
  vi.stubGlobal("window", { addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const call = vi.fn();
  const Chip = () => h("div", { onClick: () => call("removeRecord", { id: 1 }) }, [h(FrameView, { mat: null, width: "100%" })]);
  const tree = await mount(Chip, () => ({}));
  const container = tree.find(({ props }) => String(props.class).includes("container"))!;
  container.requestFullscreen = vi.fn();
  press(tree.find(({ props }) => props.title === "Toggle fullscreen")!);
  expect(container.requestFullscreen).toHaveBeenCalledOnce();
  expect(call).not.toHaveBeenCalled();
  press(container);
  expect(call).toHaveBeenCalledExactlyOnceWith("removeRecord", { id: 1 });
  vi.unstubAllGlobals();
});
