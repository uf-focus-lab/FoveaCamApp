// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// The rows of a fovea after an edit that only one of the two cameras took.
import { afterAll, expect, it, vi } from "vitest";
import { cameras, type CameraValues } from "@lib/orchestrator/camera-contract";
import { defineSession } from "@orchestrator/runtime";
import { all, mount } from "./helpers/render-tree";
import { serveWindow } from "./helpers/served-window";

const REFUSAL = "Camera r did not take the gain: access-denied";
const gain = { value: 3, min: 0, max: 47, auto: "Off" as const, holder: null, timedBy: null, other: { role: "R" as const, value: 3, auto: "Off" as const } };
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

it("hold the exposure as one for both foveas while something is timed by it, whatever the link says of the gain", async () => {
  const exposure = { ...gain, value: 8000, min: 20, max: 30_000, timedBy: "Trigger sync", other: { role: "R" as const, value: 8000, auto: "Off" as const } };
  values = { exposure, gain: { ...gain, other: null }, synced: false, format: null };
  const CameraRows = (await import("@src/components/CameraRows.vue")).default;
  const [root] = await mount(CameraRows, () => ({ serial: "l" }));
  const titled = (start: string) => all(root!).find(({ props }) => props.title?.startsWith(start));
  await vi.waitFor(() => expect(titled("Trigger sync needs one exposure for both foveas")?.props).toMatchObject({ disabled: true }));
  expect(titled("An edit of gain sets this camera only")).toBeDefined();
  expect(all(root!).filter(({ props }) => props.title === "Not now: Trigger sync needs a set exposure")).toHaveLength(2);
});
