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

const chip = async () => {
  const call = vi.fn(), tree = await mount(RecordChip, () => ({ record: { id: 7, width: 2, height: 2, data: new Uint8Array(4) }, session: { call } }));
  const cross = tree.find(({ props }) => String(props.class).includes("delete"))!;
  return { call, cross, async click(detail = 1) { send(cross, "onClick", { detail }); await nextTick(); } };
};
const popover = (onConfirm = vi.fn()) => opened(ConfirmPopover, { icon: "trash", action: "Delete permanently", danger: true, onConfirm }, onConfirm);
async function opened(component: Component, props: Record<string, unknown>, call: ReturnType<typeof vi.fn>) {
  const tree = await mount(component, () => props);
  const find = (has: (node: Node) => boolean) => tree.find(has)!;
  const panel = find(({ props }) => props.role === "dialog"), area = tree.find(({ props }) => props.role === "button") ?? find(({ props }) => String(props.class).includes("confirm-trigger"));
  let shown = false;
  const show = (to: boolean) => { shown = to; panel.props.onToggle({ newState: to ? "open" : "closed" }); };
  Object.assign(area, { setAttribute() {}, focus() {} });
  Object.assign(panel, { matches: () => shown, showPopover: () => show(true), hidePopover: () => show(false), querySelector: () => null, contains: () => false, focus() {}, style: {} });
  return { call, area, ask: () => show(true), dismiss: () => show(false), shown: () => shown, find,
    async click(node: Node, detail = 1) { send(node, "onPointerdown"); send(node, "onClick", { detail }); await nextTick(); } };
}
const isConfirm = ({ props }: Node) => String(props.class).includes("confirm-action");

it("the cross deletes that sample at its second press", async () => {
  const { call, cross, click } = await chip();
  await click();
  expect(call).not.toHaveBeenCalled();
  expect(cross.props.title).toBe("Press again to delete the sample");
  await click();
  expect(call).toHaveBeenCalledExactlyOnceWith("removeRecord", { id: 7 });
});

it("neither the second click of a double click nor a late press deletes", async () => {
  vi.useFakeTimers();
  const { call, click } = await chip();
  await click();
  await click(2);
  vi.advanceTimersByTime(3000);
  await click();
  expect(call).not.toHaveBeenCalled();
});

it("a held Enter on the trigger does not answer, nor ask again", async () => {
  const { call, area, ask, shown, find } = await popover();
  expect(send(area, "onKeydown", { key: "Enter" })).toBe(true);
  ask();
  await nextTick();
  await enter(find(isConfirm), true);
  expect([shown(), call.mock.calls]).toEqual([true, []]);
  await enter(find(isConfirm));
  expect(call).toHaveBeenCalledOnce();
  expect(send(area, "onKeydown", { key: "Enter", repeat: true })).toBe(false);
});

it("the second click of a double click does not answer the question", async () => {
  const { call, ask, shown, find, click } = await popover();
  ask();
  await nextTick();
  await click(find(isConfirm), 2);
  expect([shown(), call.mock.calls]).toEqual([true, []]);
  await click(find(isConfirm));
  expect(call).toHaveBeenCalledOnce();
});

it("the question closes when its trigger scrolls or fullscreen ends, and not for a scroll elsewhere", async () => {
  const { call, ask, shown } = await popover();
  ask();
  await nextTick();
  listeners.scroll!({ target: { contains: () => false } });
  await nextTick();
  expect(shown()).toBe(true);
  listeners.scroll!({ target: { contains: () => true } });
  await nextTick();
  expect(shown()).toBe(false);
  ask();
  await nextTick();
  listeners.fullscreenchange!({});
  await nextTick();
  expect([shown(), call.mock.calls, Object.keys(listeners)]).toEqual([false, [], []]);
});
