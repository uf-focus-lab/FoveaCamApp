// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { expect, it } from "vitest";
import { createSSRApp, h } from "vue";
import { renderToString } from "vue/server-renderer";
import UiSegmented from "@src/ui/UiSegmented.vue";

const buttons = async (props: Record<string, unknown>) => {
  const html = await renderToString(createSSRApp({ render: () => h(UiSegmented as never, { label: "Mode", modelValue: "a", ...props }) }));
  return html.match(/<button[^>]*>/g)!;
};
const options = [
  { value: "a", label: "Alpha", title: "The first" },
  { value: "b", label: "Beta" },
  { value: "c", label: "Gamma", icon: "grid", iconOnly: true },
];

it("explains an option by its own title, and an icon by its name", async () => {
  const [a, b, c] = await buttons({ options });
  expect(a).toContain('title="The first"');
  expect(b).not.toContain("title=");
  expect(c).toContain('title="Gamma"');
});

it("has one tab stop: the choice, or the first option that can be chosen", async () => {
  const stops = (all: string[]) => all.map((button) => button.includes('tabindex="0"'));
  expect(stops(await buttons({ options, modelValue: "b" }))).toEqual([false, true, false]);
  const [a, b] = [{ ...options[0], disabled: true }, options[1]];
  const all = await buttons({ options: [a, b] });
  expect(stops(all)).toEqual([false, true]);
  expect(all[0]).toMatch(/ disabled[ >]/);
});
