// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createRenderer, h, markRaw, nextTick, ref, type Component } from "vue";

type Node = { tag: string; children: Node[]; parent: Node | null; props: Record<string, any>; listeners: Record<string, (event: any) => void>; [key: string]: any };

function node(tag: string): Node {
  const self: Node = {
    tag, children: [], parent: null, props: {}, listeners: {}, value: "",
    addEventListener: (type: string, fn: (event: any) => void) => { self.listeners[type] = fn; },
    removeEventListener() {}, matches: () => false, getRootNode: () => ({}),
  };
  Object.defineProperty(self, "parentElement", { get: () => self.parent });
  return markRaw(self);
}
const { createApp } = createRenderer<Node, Node>({
  createElement: node, createText: () => node("#text"), createComment: () => node("#comment"),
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
  vi.stubGlobal("window", { addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal("document", {});
  vi.stubGlobal("ShadowRoot", class {});
  vi.stubGlobal("Document", class {});
  vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} });
});
afterEach(() => vi.unstubAllGlobals());

const all = (n: Node): Node[] => [n, ...n.children.flatMap(all)];
async function mount(component: Component, props: () => Record<string, unknown>) {
  const root = node("root");
  createApp({ render: () => h(component, props()) }).mount(root);
  await nextTick();
  return all(root);
}

async function field(props: Record<string, unknown>, start: number) {
  const { default: UiNumberField } = await import("@src/ui/UiNumberField.vue");
  const model = ref(start);
  const input = (await mount(UiNumberField, () => ({
    label: "x", min: 0, max: 100, digits: 1, step: 0.5, ...props,
    modelValue: model.value, "onUpdate:modelValue": (value: number) => { model.value = value; },
  }))).find(n => n.tag === "input")!;
  const key = async (name: string) => { input.props.onKeydown({ key: name, preventDefault() {} }); await nextTick(); };
  const type = (text: string) => { input.value = text; input.listeners.input({ target: input }); };
  const blur = async () => { input.props.onBlur(); await nextTick(); };
  return { model, key, type, blur, get text() { return input.value; }, get invalid() { return input.props["aria-invalid"]; } };
}

it("clamps a bounded field on Enter and blur, and restores on Escape", async () => {
  const f = await field({ bounded: true }, 5);
  f.type("9999");
  expect(f.model.value).toBe(5);
  await f.key("Enter");
  expect([f.model.value, f.text]).toEqual([100, "100.0"]);
  f.type("9999");
  await f.blur();
  expect([f.model.value, f.text]).toEqual([100, "100.0"]);
  f.type("12");
  await f.key("Escape");
  expect([f.model.value, f.text]).toEqual([100, "100.0"]);
  f.type("abc");
  await f.blur();
  expect([f.model.value, f.text]).toEqual([100, "100.0"]);
});

it("reads an empty field as its empty value and shows that value as empty", async () => {
  const f = await field({ bounded: true, emptyValue: 0 }, 7.5);
  f.type("");
  await f.key("Enter");
  expect([f.model.value, f.text]).toEqual([0, ""]);
  f.type("3");
  await f.key("Enter");
  expect([f.model.value, f.text]).toEqual([3, "3.0"]);
});

it("refuses an out-of-range number in a field that is not bounded", async () => {
  const f = await field({ emptyValue: 0 }, 5);
  f.type("9999");
  await f.blur();
  expect([f.model.value, f.text, f.invalid]).toEqual([5, "9999", true]);
  await f.key("Escape");
  expect([f.text, f.invalid]).toEqual(["5.0", false]);
});

it("titles a toggle with its label unless given a title", async () => {
  const { default: UiToggle } = await import("@src/ui/UiToggle.vue");
  const title = async (props: Record<string, unknown>) =>
    (await mount(UiToggle, () => ({ modelValue: false, label: "Rectify", ...props }))).find(n => n.tag === "button")!.props.title;
  expect(await title({})).toBe("Rectify");
  expect(await title({ title: "Unavailable" })).toBe("Unavailable");
});
