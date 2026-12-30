// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { afterEach, expect, it, vi } from "vitest";
import { nextTick, ref } from "vue";
import { mount } from "./helpers/render-tree";

afterEach(() => vi.unstubAllGlobals());

async function stepper(start: number) {
  vi.stubGlobal("HTMLInputElement", class {});
  vi.stubGlobal("window", { addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal("ShadowRoot", class {});
  vi.stubGlobal("Document", class {});
  vi.stubGlobal("document", {});
  vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} });
  const { default: RangeSelect } = await import("@src/components/RangeSelect.vue");
  const index = ref(start);
  const tree = await mount(RangeSelect, () => ({ modelValue: index.value, count: 5, "onUpdate:modelValue": (value: number) => { index.value = value; } }));
  const input = tree.find(({ tag }) => tag === "input")!, root = tree.find(({ props }) => String(props.class).includes("range-select"))!;
  const type = async (text: string) => {
    input.value = text;
    input.listeners.input({ target: input });
    input.props.onKeydown({ key: "Enter", preventDefault() {} });
    await nextTick();
    return [index.value, input.value];
  };
  return { index, input, root, type };
}

it("wraps a typed index past either end, as the arrows do", async () => {
  const { type } = await stepper(2);
  expect(await type("4")).toEqual([3, "4"]);
  expect(await type("5")).toEqual([4, "5"]);
  expect(await type("7")).toEqual([1, "2"]);
  expect(await type("0")).toEqual([4, "5"]);
});

it("steps once for an arrow key and leaves the key to the page", async () => {
  const { index, input, root } = await stepper(4);
  const event = { key: "ArrowDown", target: input, preventDefault: vi.fn(), stopPropagation: vi.fn() };
  input.props.onKeydown(event);
  root.props.onKeydown(event);
  await nextTick();
  expect(index.value).toBe(0);
  expect(event.stopPropagation).not.toHaveBeenCalled();
});
