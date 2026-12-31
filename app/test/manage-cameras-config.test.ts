// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// The page of a camera when the session refuses, and while the cameras are tested.
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { effectScope, h, type Component } from "vue";
import type { Session } from "@lib/orchestrator/client";
import { manageCameras, type CameraView } from "@modules/manage-cameras/contract";
import { defineSession } from "@orchestrator/runtime";
import { mount } from "./helpers/render-tree";
import { mounted, mountTray, refuse, serveWindow } from "./helpers/served-window";

vi.mock("@src/components/StreamView.vue", () => ({ default: { render: () => null } }));

const view = { description: "A", pixel_format: "BayerRG8", pixel_format_options: ["BayerRG8", "BayerRG12p"] } as CameraView;
const pair = { left: "A", right: "B", divergent: [], budget: { pulseUs: 0, maxRateHz: 0, minIntervalMs: 0, exposureUsL: 0, exposureUsR: 0 } };
const served = defineSession("manage-cameras", manageCameras, () =>
  ({ commands: { setPixelFormat: refuse, setPairPixelFormat: refuse, unifyPair: refuse } as never }));

let page: Awaited<ReturnType<typeof serveWindow>>;
let session: Session<typeof manageCameras>;
let Boundary: Component, CameraConfig: Component;
const scope = effectScope();

beforeAll(async () => {
  page = await serveWindow(served);
  await mountTray();
  session = scope.run(() => page.client.useSession(manageCameras, "manage-cameras"))!;
  Boundary = (await import("@src/components/ErrorBoundary.vue")).default;
  CameraConfig = (await import("@modules/manage-cameras/CameraConfig.vue")).default;
});
afterAll(() => { scope.stop(); page.close(); });

async function open(variant: "single" | "pair", telemetry: object = {}) {
  page.client.clearErrors();
  const shown = { views: { A: view, B: view }, pair, trigger_testing: false, ...telemetry };
  served.telemetry(shown);
  await vi.waitFor(() => expect(session.telemetry).toMatchObject(shown));
  const tree = await mount(Boundary, () => ({}), { default: () => h(CameraConfig, { serial: "A", variant, session }) });
  return { tree, format: () => tree.find(({ props }) => props["aria-label"] === "Pixel format")! };
}

it.each(["single", "pair"] as const)("keeps the page and shows the real format after a refused one (%s)", async (variant) => {
  const { format } = await open(variant), select = format();
  select.options[1].selected = true;
  select.listeners.change({ target: select });
  await page.refused();
  expect(mounted(select)).toBe(true);
  expect(select.selectedIndex).toBe(0);
  expect(select.props.disabled).toBeFalsy();
});

it("keeps the page after a refused Unify", async () => {
  const { tree } = await open("pair", { pair: { ...pair, divergent: ["pixel_format"] } });
  const button = tree.find(({ props }) => props.title?.startsWith("Copy the left"))!;
  button.props.onClick({ detail: 1 });
  await page.refused();
  expect(mounted(button)).toBe(true);
  expect(button.props.disabled).toBeFalsy();
});

it("offers Unify beside the other controls while only exposure or gain differ", async () => {
  const shown = async (key: string) => {
    const { tree, format } = await open("pair", { pair: { ...pair, divergent: [key] } });
    return { format: !!format(), unify: tree.some(({ props }) => props.title?.startsWith("Copy the left")),
      test: tree.some(({ props }) => props.title?.startsWith("Fires a real")) };
  };
  expect(await shown("exposure")).toEqual({ format: true, unify: true, test: true });
  expect(await shown("gain_auto")).toEqual({ format: true, unify: true, test: true });
  expect(await shown("pixel_format")).toEqual({ format: false, unify: true, test: true });
});

it.each(["single", "pair"] as const)("offers no format while the triggers are tested (%s)", async (variant) => {
  expect((await open(variant, { trigger_testing: true })).format().props.disabled).toBe(true);
});
