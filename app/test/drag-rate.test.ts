// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// A 5 s drag from a 1 kHz pointer on each mounted pointer surface: at most one value per
// 60 Hz frame leaves the control, and the last one leaves before the release.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createRenderer, h, markRaw, nextTick, reactive, type Component } from "vue";

type Node = { tag: string; children: Node[]; parent: Node | null; props: Record<string, any>; [key: string]: unknown };
const box = { left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100 };
let listeners: Map<string, Set<(event: unknown) => void>>;
let frames: Map<number, () => void>;

function node(tag: string): Node {
  const self: Node = {
    tag, children: [], parent: null, props: {}, isConnected: true, clientWidth: 100, ownerDocument: { activeElement: null },
    getBoundingClientRect: () => box, contains: () => true, focus() {}, blur() {},
    setPointerCapture() {}, releasePointerCapture() {}, hasPointerCapture: () => false,
  };
  return markRaw(self);
}
const { createApp } = createRenderer<Node, Node>({
  createElement: node,
  createText: () => node("#text"),
  createComment: () => node("#comment"),
  setText() {}, setElementText() {},
  parentNode: n => n.parent,
  nextSibling: n => n.parent?.children[n.parent.children.indexOf(n) + 1] ?? null,
  insert(child, parent, anchor) {
    child.parent = parent;
    parent.children.splice(anchor ? parent.children.indexOf(anchor) : parent.children.length, 0, child);
  },
  remove(child) { child.parent?.children.splice(child.parent.children.indexOf(child), 1); },
  patchProp(el, key, _, value) { el.props[key] = value; },
});

beforeEach(() => {
  listeners = new Map();
  frames = new Map();
  let id = 0;
  const target = {
    addEventListener: (type: string, fn: (event: unknown) => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener: (type: string, fn: (event: unknown) => void) => listeners.get(type)?.delete(fn),
  };
  vi.stubGlobal("window", target);
  vi.stubGlobal("document", { hidden: false, elementFromPoint: () => ({}) });
  vi.stubGlobal("requestAnimationFrame", (fn: () => void) => (frames.set(++id, fn), id));
  vi.stubGlobal("cancelAnimationFrame", (n: number) => frames.delete(n));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
});
afterEach(() => vi.unstubAllGlobals());

const fire = (type: string, event: unknown) => { for (const fn of [...listeners.get(type) ?? []]) fn(event); };
function runFrame() {
  const due = [...frames.values()];
  frames.clear();
  for (const fn of due) fn();
}

const surfaces: { name: string; load: () => Promise<{ default: Component }>; props: Record<string, unknown>;
  press: string; move: string; up: string; value: string; end?: string; final: number }[] = [
  { name: "UiPosView", load: () => import("@src/ui/UiPosView.vue"), props: { pos: { x: 0, y: 0 }, lim: 100, interactive: true },
    press: "onPointerdown", move: "pointermove", up: "pointerup", value: "onMove", end: "onEnd", final: 20 },
  { name: "PosView", load: () => import("@src/components/PosView.vue"), props: { pos: { x: 0, y: 0 }, lim: 100 },
    press: "onMousedown", move: "mousemove", up: "mouseup", value: "onSelect", final: 22.94 },
  { name: "RangeSlider", load: () => import("@src/ui/RangeSlider.vue"), props: { modelValue: 0 },
    press: "onPointerdown", move: "pointermove", up: "pointerup", value: "onUpdate:modelValue", final: 60 },
];

async function mount(Surface: Component, props: () => Record<string, unknown>) {
  const root = node("root");
  const app = createApp({ render: () => h(Surface, props()) });
  app.mount(root);
  await nextTick();
  const nodes = root.children.flatMap(function all(n: Node): Node[] { return [n, ...n.children.flatMap(all)]; });
  return { app, find: (listener: string) => nodes.find(n => n.props[listener] && (n.props.role || n.tag === "rect"))! };
}
const pointer = (ms: number, buttons = 1) => ({ clientX: 10 + ms * 0.01, clientY: 20, buttons, button: 0, isPrimary: true,
  pointerId: 1, pointerType: "mouse", preventDefault() {}, stopPropagation() {} });

it.each(surfaces)("$name sends one value per frame and the exact last one", async ({ load, props, press, move, up, value, end, final }) => {
  const { default: Surface } = await load();
  const sent: unknown[] = [];
  const bound = reactive({ ...props });
  const { app, find } = await mount(Surface, () => ({ ...bound,
    [value]: (v: unknown) => { sent.push(v); }, ...end && { [end]: () => { sent.push(null); } } }));
  find(press).props[press](pointer(0));
  for (let ms = 1; ms <= 5000; ms++) {
    fire(move, pointer(ms));
    if (ms % 16 === 0) runFrame();
  }
  const during = sent.length;
  fire(up, pointer(5000, 0));
  const steps = Math.floor(5000 / 16);
  expect(during).toBeGreaterThan(steps - 5);
  expect(during).toBeLessThanOrEqual(steps + 2);
  if (end || value === "onSelect") expect(sent.at(-1)).toBeNull();
  const last = sent.filter(v => v !== null).at(-1);
  expect(typeof last === "number" ? last : (last as { x: number }).x).toBeCloseTo(final, 6);
  const count = sent.length;
  runFrame();
  expect(sent.length).toBe(count);
  app.unmount();
});

it.each(surfaces)("$name unmounted mid-drag sends its last value", async ({ load, props, press, move, value, end, final }) => {
  const { default: Surface } = await load();
  const sent: unknown[] = [];
  const { app, find } = await mount(Surface, () => ({ ...props,
    [value]: (v: unknown) => { sent.push(v); }, ...end && { [end]: () => { sent.push(null); } } }));
  find(press).props[press](pointer(0));
  for (const ms of [1000, 5000]) fire(move, pointer(ms));
  app.unmount();
  if (end || value === "onSelect") expect(sent.at(-1)).toBeNull();
  const last = sent.filter(v => v !== null).at(-1);
  expect(typeof last === "number" ? last : (last as { x: number }).x).toBeCloseTo(final, 6);
  expect([...listeners.values()].every(set => set.size === 0)).toBe(true);
});

it.each(surfaces)("$name lets go when the window loses focus mid-drag", async ({ load, props, press, move, value, end, final }) => {
  const { default: Surface } = await load();
  const sent: unknown[] = [];
  const { app, find } = await mount(Surface, () => ({ ...props,
    [value]: (v: unknown) => { sent.push(v); }, ...end && { [end]: () => { sent.push(null); } } }));
  find(press).props[press](pointer(0));
  for (const ms of [1000, 5000]) fire(move, pointer(ms));
  fire("blur", {});
  if (end || value === "onSelect") expect(sent.at(-1)).toBeNull();
  const last = sent.filter(v => v !== null).at(-1);
  expect(typeof last === "number" ? last : (last as { x: number }).x).toBeCloseTo(final, 6);
  const count = sent.length;
  fire(move, pointer(2000));
  runFrame();
  expect(sent.length).toBe(count);
  app.unmount();
});

it("RangeSlider disabled mid-drag lets go and drops what it had not sent", async () => {
  const { default: Surface } = await import("@src/ui/RangeSlider.vue");
  const sent: number[] = [], bound = reactive({ modelValue: 0, disabled: false });
  const { app, find } = await mount(Surface, () => ({ ...bound, "onUpdate:modelValue": (v: number) => { sent.push(v); } }));
  find("onPointerdown").props.onPointerdown(pointer(0));
  fire("pointermove", pointer(5000));
  const before = [...sent];
  bound.disabled = true;
  await nextTick();
  fire("pointermove", pointer(2000));
  runFrame();
  expect(sent).toEqual(before);
  app.unmount();
  expect(sent).toEqual(before);
});

it("UiPosView adds up fine arrow steps while the mirror's reading is unchanged", async () => {
  const { default: Pad } = await import("@src/ui/UiPosView.vue");
  const xs: number[] = [];
  const { app, find } = await mount(Pad, () => ({ pos: { x: 0, y: 0 }, lim: 100, interactive: true,
    onMove: ({ x }: { x: number }) => { xs.push(x); } }));
  const pad = find("onKeydown");
  for (let i = 0; i < 3; i++) {
    pad.props.onKeydown({ key: "ArrowRight", ctrlKey: true, preventDefault() {}, target: pad });
    runFrame();
    await nextTick();
  }
  expect(xs).toEqual([0.5, 1, 1.5]);
  app.unmount();
});

it("UiPosView without a keyboard takes no focus and no keys, and still a drag", async () => {
  const { default: Pad } = await import("@src/ui/UiPosView.vue");
  for (const keyboard of [true, false]) {
    const xs: number[] = [], focus = vi.fn(), prevented = vi.fn();
    const { app, find } = await mount(Pad, () => ({ pos: { x: 0, y: 0 }, lim: 100, interactive: true, keyboard,
      onMove: ({ x }: { x: number }) => { xs.push(x); } }));
    const pad = Object.assign(find("onKeydown"), { focus });
    expect(pad.props.tabindex).toBe(keyboard ? 0 : undefined);
    pad.props.onKeydown({ key: "ArrowRight", shiftKey: true, preventDefault: prevented, target: pad });
    runFrame();
    await nextTick();
    expect([xs.length, prevented.mock.calls.length]).toEqual(keyboard ? [1, 1] : [0, 0]);
    pad.props.onPointerdown(pointer(1000));
    await nextTick();
    runFrame();
    expect(focus).toHaveBeenCalledTimes(keyboard ? 1 : 0);
    expect(xs.length).toBeGreaterThan(keyboard ? 1 : 0);
    app.unmount();
  }
});
