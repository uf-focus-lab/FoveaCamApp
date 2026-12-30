// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { expect, it } from "vitest";
import { createSSRApp, h, type Component } from "vue";
import { renderToString } from "vue/server-renderer";
import UiPanel from "@src/ui/UiPanel.vue";
import UiRow from "@src/ui/UiRow.vue";

type Slots = Record<string, () => unknown>;
const render = (component: Component, props: object, slots: Slots = {}) =>
  renderToString(createSSRApp({ render: () => h(component as never, props, slots) }));

it("puts a row's label, control and value in this order", async () => {
  const html = await render(UiRow, { label: "Gain" }, { default: () => h("input"), value: () => "3 dB", mark: () => h("i") });
  expect(html).toMatch(/Gain.*<i .*<input .*3 dB/s);
  expect(html).not.toContain("ui-row--readout");
});

it("is a read-out without a control", async () => {
  const html = await render(UiRow, { label: "Gain" }, { value: () => "3 dB" });
  expect(html).toContain("ui-row--readout");
  expect(html).not.toContain("ui-row-control");
});

it("has a panel head only for a title or what stands beside it", async () => {
  expect(await render(UiPanel, {}, { default: () => "body" })).not.toContain("<header");
  expect(await render(UiPanel, { title: "Pair" })).toMatch(/<header[^>]*>.*Pair/s);
  expect(await render(UiPanel, {}, { head: () => "OK" })).toMatch(/<header[^>]*>.*OK/s);
});

it("draws a line only when asked", async () => {
  expect(await render(UiPanel, {})).not.toContain("ui-panel--line");
  expect(await render(UiPanel, { line: true })).toContain("ui-panel--line");
});
