// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { nextTick, type Component } from "vue";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import ConfirmPopover from "@src/ui/ConfirmPopover.vue";
import RecordChip from "@modules/calibrate-intrinsic/RecordChip.vue";
import { mount, type Node } from "./helpers/render-tree";

// No canvas here: the chip shows no picture.
vi.mock("@lib/mat", async (original) => ({ ...await original<object>(), makeMat: () => null }));

let listeners: Record<string, (event: object) => void>;
beforeEach(() => {
  listeners = {};
  vi.stubGlobal("window", { addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal("addEventListener", () => {});
  vi.stubGlobal("removeEventListener", () => {});
  vi.stubGlobal("HTMLButtonElement", class {});
  vi.stubGlobal("document", { documentElement: { clientWidth: 800, clientHeight: 600 }, activeElement: {},
    addEventListener: (type: string, listener: (event: object) => void) => { listeners[type] = listener; }, removeEventListener: (type: string) => { delete listeners[type]; } });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

/** An event as the page sends it: up from `target` until it is stopped. */
function send(target: Node, handler: string, init: object = {}) {
  let stopped = false;
  const event = { target, currentTarget: target, preventDefault: vi.fn(), stopPropagation: () => { stopped = true; }, ...init };
  for (let at: Node | null = target; at && !stopped; at = at.parent) {
    event.currentTarget = at;
    at.props[handler]?.(event);
  }
  return !event.preventDefault.mock.calls.length;
}

/** Enter as a button takes it: a click, unless the keydown was prevented. */
async function enter(button: Node, repeat = false) {
  if (send(button, "onKeydown", { key: "Enter", repeat })) send(button, "onClick", { detail: 0 });
  await nextTick();
}

const chip = (call = vi.fn()) => opened(RecordChip, { record: { id: 7, width: 2, height: 2, data: new Uint8Array(4) }, session: { call } }, call);
async function opened(component: Component, props: Record<string, unknown>, call: ReturnType<typeof vi.fn>) {
  const tree = await mount(component, () => props);
  const find = (has: (node: Node) => boolean) => tree.find(has)!;
  const panel = find(({ props }) => props.role === "dialog"), area = tree.find(({ props }) => props.role === "button") ?? find(({ props }) => String(props.class).includes("confirm-trigger"));
  const picture = tree.find(({ props }) => String(props.class).includes("container"))!;
  let shown = false;
  const show = (to: boolean) => { shown = to; panel.props.onToggle({ newState: to ? "open" : "closed" }); };
  Object.assign(area, { setAttribute() {}, focus() {} });
  Object.assign(panel, { matches: () => shown, showPopover: () => show(true), hidePopover: () => show(false), querySelector: () => null, contains: () => false, focus() {}, style: {} });
  return { call, area, picture, ask: () => show(true), dismiss: () => show(false), shown: () => shown, find,
    async click(node: Node, detail = 1) { send(node, "onPointerdown"); send(node, "onClick", { detail }); await nextTick(); } };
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

it("a held Enter asks and does not answer; a new press does", async () => {
  const { call, area, shown, find } = await chip();
  send(area, "onKeydown", { key: "Enter" });
  await nextTick();
  await enter(find(isConfirm), true);
  expect([shown(), call.mock.calls]).toEqual([true, []]);
  await enter(find(isConfirm));
  expect([shown(), call.mock.calls.length]).toEqual([false, 1]);
  send(area, "onKeydown", { key: "Enter", repeat: true });
  await nextTick();
  expect(shown()).toBe(false);
});

it("a held Enter on an icon trigger does not answer either, nor ask again", async () => {
  const onConfirm = vi.fn();
  const { area, ask, shown, find } = await opened(ConfirmPopover, { icon: "trash", action: "Delete permanently", danger: true, onConfirm }, onConfirm);
  expect(send(area, "onKeydown", { key: "Enter" })).toBe(true);
  ask();
  await nextTick();
  await enter(find(isConfirm), true);
  expect([shown(), onConfirm.mock.calls]).toEqual([true, []]);
  await enter(find(isConfirm));
  expect(onConfirm).toHaveBeenCalledOnce();
  expect(send(area, "onKeydown", { key: "Enter", repeat: true })).toBe(false);
});

it("a fresh click answers at once, 50 ms after the question", async () => {
  vi.useFakeTimers();
  const { call, picture, find, click } = await chip();
  await click(picture);
  vi.advanceTimersByTime(50);
  await click(find(isConfirm));
  expect(call).toHaveBeenCalledExactlyOnceWith("removeRecord", { id: 7 });
});

it("the second click of a double click does not answer", async () => {
  const { call, picture, shown, find, click } = await chip();
  await click(picture);
  await click(find(isConfirm), 2);
  expect([shown(), call.mock.calls]).toEqual([true, []]);
  await click(find(isConfirm));
  expect(call).toHaveBeenCalledOnce();
});

it("the question closes when its chip scrolls or fullscreen ends, and not for a scroll elsewhere", async () => {
  const { call, picture, shown, click } = await chip();
  await click(picture);
  listeners.scroll!({ target: { contains: () => false } });
  await nextTick();
  expect(shown()).toBe(true);
  listeners.scroll!({ target: { contains: () => true } });
  await nextTick();
  expect(shown()).toBe(false);
  await click(picture);
  listeners.fullscreenchange!({});
  await nextTick();
  expect([shown(), call.mock.calls, Object.keys(listeners)]).toEqual([false, [], []]);
});
