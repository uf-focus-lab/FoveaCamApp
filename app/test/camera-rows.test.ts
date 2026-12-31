// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// The rows of a fovea after an edit that only one of the two cameras took.
import { afterAll, expect, it, vi } from "vitest";
import { cameras, type CameraValues } from "@lib/orchestrator/camera-contract";
import { defineSession } from "@orchestrator/runtime";
import { all, mount } from "./helpers/render-tree";
import { serveWindow } from "./helpers/served-window";

const REFUSAL = "Camera r did not take the gain: access-denied";
const gain = { value: 3, min: 0, max: 47, auto: "Off" as const, holder: null, autoBlocked: null, other: { role: "R" as const, value: 3, auto: "Off" as const } };
let values: CameraValues = { exposure: null, gain, synced: true, format: "BayerRG12p" };
const served = defineSession("cameras", cameras, () => ({ commands: {
  cameraValues: () => values,
  setCameraValue: () => {
    values = { ...values, gain: { ...gain, value: 9 } };
    throw new Error(REFUSAL);
  },
  setFoveaSync: () => {},
} }));

const page = await serveWindow(served);
afterAll(() => page.close());

it("say which camera refused, on the row that differs since", async () => {
  const CameraRows = (await import("@src/components/CameraRows.vue")).default;
  const [root] = await mount(CameraRows, () => ({ serial: "l" }));
  const find = (test: (props: Record<string, any>) => boolean) => all(root!).find(({ props }) => test(props));
  const once = await vi.waitFor(() => find((props) => props["aria-label"] === "Auto gain once") ?? Promise.reject(new Error("no row")));
  expect(find((props) => props.title?.startsWith("Right: "))).toBeUndefined();
  once.props.onClick({ detail: 1 });
  await vi.waitFor(() => expect(find((props) => props.title?.startsWith("Right: "))?.props.title)
    .toBe(`Right: 3.0 dB\n${REFUSAL}\nThe next edit sets both`));
});
