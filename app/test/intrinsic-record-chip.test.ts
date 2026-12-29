// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { nextTick } from "vue";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import RecordChip from "@modules/calibrate-intrinsic/RecordChip.vue";
import { mount, type Node } from "./helpers/render-tree";

// No canvas here: the chip shows no picture.
vi.mock("@lib/mat", async (original) => ({ ...await original<object>(), makeMat: () => null }));

beforeEach(() => {
  vi.stubGlobal("window", { addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal("addEventListener", () => {});
  vi.stubGlobal("removeEventListener", () => {});
  vi.stubGlobal("HTMLButtonElement", class {});
  vi.stubGlobal("document", { documentElement: { clientWidth: 800, clientHeight: 600 }, activeElement: {} });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => vi.unstubAllGlobals());

/** An event as the page sends it: up from `target` until it is stopped. */
function send(target: Node, handler: string, init: object = {}) {
  let stopped = false;
  const event = { target, currentTarget: target, preventDefault: vi.fn(), stopPropagation: () => { stopped = true; }, ...init };
  for (let at: Node | null = target; at && !stopped; at = at.parent) {
    event.currentTarget = at;
    at.props[handler]?.(event);
  }
}

async function chip() {
  const call = vi.fn();
  const tree = await mount(RecordChip, () => ({ record: { id: 7, width: 2, height: 2, data: new Uint8Array(4) }, session: { call } }));
  const find = (has: (node: Node) => boolean) => tree.find(has)!;
  const panel = find(({ props }) => props.role === "dialog"), area = find(({ props }) => props.role === "button");
  const picture = find(({ props }) => String(props.class).includes("container"));
  let shown = false;
  const show = (to: boolean) => { shown = to; panel.props.onToggle({ newState: to ? "open" : "closed" }); };
  Object.assign(area, { setAttribute() {}, focus() {} });
  Object.assign(panel, { matches: () => shown, showPopover: () => show(true), hidePopover: () => show(false), querySelector: () => null, contains: () => false, focus() {}, style: {} });
  return { call, area, picture, dismiss: () => show(false), shown: () => shown, find,
    async click(node: Node) { send(node, "onPointerdown"); send(node, "onClick"); await nextTick(); } };
}
const isConfirm = ({ props }: Node) => String(props.class).includes("confirm-action");

it("a click on the picture asks, and only the confirm button deletes that sample", async () => {
  const { call, picture, shown, find, click } = await chip();
  await click(picture);
  expect([shown(), call.mock.calls]).toEqual([true, []]);
  await click(find(isConfirm));
  expect(call).toHaveBeenCalledExactlyOnceWith("removeRecord", { id: 7 });
  expect(shown()).toBe(false);
});

it("a cancel deletes nothing, by Escape or by a second click", async () => {
  const { call, picture, shown, dismiss, click } = await chip();
  await click(picture);
  dismiss();
  await nextTick();
  await click(picture);
  expect(shown()).toBe(true);
  await click(picture);
  expect([shown(), call.mock.calls]).toEqual([false, []]);
});

it("Enter on the focused chip asks", async () => {
  const { call, area, shown } = await chip();
  send(area, "onKeydown", { key: "Enter" });
  await nextTick();
  expect([shown(), call.mock.calls]).toEqual([true, []]);
});

it("the fullscreen button enlarges the picture and asks nothing", async () => {
  const { call, picture, shown, find, click } = await chip();
  picture.requestFullscreen = vi.fn();
  const button = find(({ props }) => props.title === "Toggle fullscreen");
  await click(button);
  send(button, "onKeydown", { key: "Enter" });
  await nextTick();
  expect(picture.requestFullscreen).toHaveBeenCalledOnce();
  expect([shown(), call.mock.calls]).toEqual([false, []]);
});
