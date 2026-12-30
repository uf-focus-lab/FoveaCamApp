// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { afterEach, expect, it, vi } from "vitest";
import { nextTick } from "vue";
import { all, mount } from "./helpers/render-tree";

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

it("dials once for an Enter in the address field", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const applied: unknown[] = [];
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("window", { addEventListener() {}, removeEventListener() {}, foveaBridge: {
    onAgentStatus: () => () => {}, getAgentStatus: async () => undefined,
    onConnectorState: () => () => {}, getConnectorState: () => new Promise(() => {}),
    onConnectorOperations: () => () => {}, watchConnectorLog: async () => [],
    applyConnectorSettings: (patch: unknown) => { applied.push(patch); return new Promise(() => {}); },
  } });
  const { default: ConnectorPanel } = await import("@src/connector/ConnectorPanel.vue");
  const tree = await mount(ConnectorPanel, () => ({}));
  const form = tree.find(({ tag }) => tag === "form")!, field = all(form).find(({ tag }) => tag === "input")!;
  field.props.onInput({ target: { value: "10.0.0.5:8100" } });
  await nextTick();

  // A form with one text field submits on Enter by itself.
  const enter = { key: "Enter", preventDefault() {}, target: field };
  for (const handler of [field.props.onKeydown].flat()) handler?.(enter);
  form.props.onSubmit(enter);
  expect(applied).toEqual([{ dial: ["ws://10.0.0.5:8100/connect"] }]);
});
