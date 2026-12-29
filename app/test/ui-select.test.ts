// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { expect, it } from "vitest";
import { createSSRApp, h } from "vue";
import { renderToString } from "vue/server-renderer";
import UiSelect from "@src/ui/UiSelect.vue";

const render = (props: Record<string, unknown>) =>
  renderToString(createSSRApp({ render: () => h(UiSelect as never, { label: "Role", ...props }) }));
const chosen = (html: string) => html.match(/<option[^>]* selected[^>]*>[^<]*/g)?.map((option) => option.split(">")[1]);

it("chooses by value, whatever its type", async () => {
  const roles = [{ value: undefined, label: "None" }, { value: "L", label: "Left" }];
  expect(chosen(await render({ modelValue: "L", options: roles }))).toEqual(["Left"]);
  const modes = [{ value: true, label: "Manual" }, { value: false, label: "Auto" }];
  expect(chosen(await render({ modelValue: false, options: modes }))).toEqual(["Auto"]);
});

it("names itself, and passes on what is off and what explains an option", async () => {
  const html = await render({ modelValue: 1, disabled: true, title: "Why", options: [{ value: 1, label: "One", title: "First" }, { value: 2, label: "Two", disabled: true }] });
  expect(html).toMatch(/<span[^>]*title="Why"/);
  expect(html).toMatch(/<select[^>]*aria-label="Role"[^>]* disabled/);
  expect(html).toMatch(/<option[^>]*title="First"/);
  expect(html).toMatch(/<option[^>]* disabled[^>]*>Two/);
});
