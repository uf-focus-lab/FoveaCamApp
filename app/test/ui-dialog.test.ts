// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { expect, it, vi } from "vitest";
import UiDialog from "@src/ui/UiDialog.vue";
import { mount } from "./helpers/render-tree";

async function pressOutside(decision: boolean) {
  const close = vi.fn();
  const tree = await mount(UiDialog, () => ({ title: "Title", open: true, decision, "onUpdate:open": close }));
  const dialog = tree.find(({ tag }) => tag === "dialog")!;
  dialog.props.onClick({ target: dialog });
  return close.mock.calls;
}

it("closes on a press outside, unless it asks for a decision", async () => {
  expect(await pressOutside(false)).toEqual([[false]]);
  expect(await pressOutside(true)).toEqual([]);
});
