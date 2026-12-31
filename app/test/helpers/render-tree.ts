// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// Mounts a component on plain objects, for tests of what it does without a DOM.
import { createRenderer, h, markRaw, nextTick, type Component } from "vue";

export type Node = { tag: string; children: Node[]; parent: Node | null; props: Record<string, any>; listeners: Record<string, (event: any) => void>; [key: string]: any };

function node(tag: string): Node {
  const self: Node = {
    tag, children: [], parent: null, props: {}, listeners: {}, value: "",
    addEventListener: (type: string, fn: (event: any) => void) => { self.listeners[type] = fn; },
    removeEventListener() {}, matches: () => false, getRootNode: () => ({}),
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }),
  };
  Object.defineProperty(self, "parentElement", { get: () => self.parent });
  if (tag === "select") asSelect(self);
  if (tag === "dialog") Object.assign(self, { open: false, showModal() {}, close() {} });
  return markRaw(self);
}
/** What `v-model` uses of a `<select>`: its options, one of them selected. */
function asSelect(self: Node): void {
  let index = -1;
  Object.defineProperty(self, "options", { get: () => self.children.filter(({ tag }) => tag === "option").map((option, i) => ({
    value: option.props.value, get selected() { return i === index; }, set selected(on: boolean) { if (on) index = i; },
  })) });
  Object.defineProperty(self, "selectedIndex", { get: () => index, set: (to: number) => { index = to; } });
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
  insertStaticContent(_, parent) {
    const child = node("#static");
    child.parent = parent;
    parent.children.push(child);
    return [child, child];
  },
  patchProp(el, key, _, value) { el.props[key] = value; },
});

export const all = (n: Node): Node[] => [n, ...n.children.flatMap(all)];
export async function mount(component: Component, props: () => Record<string, unknown>, slots?: object) {
  const root = node("root");
  createApp({ render: () => h(component, props(), slots) }).mount(root);
  await nextTick();
  return all(root);
}
