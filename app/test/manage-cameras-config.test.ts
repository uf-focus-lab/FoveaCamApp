// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// The page of a camera when the session refuses, and while the cameras are tested.
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { effectScope, h, nextTick, type Component } from "vue";
import { Channel, topic, type Endpoint, type SessionSubscription } from "@lib/orchestrator/protocol";
import type { Session } from "@lib/orchestrator/client";
import { manageCameras, type CameraView } from "@modules/manage-cameras/contract";
import { defineSession } from "@orchestrator/runtime";
import { mount, type Node } from "./helpers/render-tree";

vi.mock("@src/components/StreamView.vue", () => ({ default: { render: () => null } }));

const refused = async () => {
  await vi.waitFor(() => expect(client.errorTray).toHaveLength(1));
  for (let i = 0; i < 3; i++) await nextTick();
};
const { port1, port2 } = new MessageChannel();
const refuse = async () => { throw new Error("access-denied"); };
const view = { description: "A", pixel_format: "BayerRG8", pixel_format_options: ["BayerRG8", "BayerRG12p"] } as CameraView;
const pair = { left: "A", right: "B", divergent: [], budget: { pulseUs: 0, maxRateHz: 0, minIntervalMs: 0, exposureUsL: 0, exposureUsR: 0 } };

let publish: (patch: object) => void;
let session: Session<typeof manageCameras>;
const scope = effectScope();
let client: typeof import("@lib/orchestrator/client");
let Boundary: Component, CameraConfig: Component;

beforeAll(async () => {
  const listeners = new Set<(event: unknown) => void>();
  vi.stubGlobal("window", {
    addEventListener: (_: string, fn: (event: unknown) => void) => listeners.add(fn),
    removeEventListener: (_: string, fn: (event: unknown) => void) => listeners.delete(fn),
    postMessage() {},
    foveaBridge: {
      onOrchestratorDown: () => {},
      connectOrchestrator: () => { for (const fn of [...listeners]) fn({ data: "orchestrator:port", ports: [port1] }); },
    },
  });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const endpoint: Endpoint = { post: (data) => port2.postMessage(data), onMessage: (cb) => { port2.onmessage = (e) => cb(e.data); } };
  const server = new Channel(endpoint);
  const served = defineSession("manage-cameras", manageCameras, (s) => {
    publish = (patch) => s.telemetry(patch);
    return { commands: { setPixelFormat: refuse, setPairPixelFormat: refuse, unifyPair: refuse } as never };
  });
  served.attach(server);
  server.on(topic.subscribe, ({ scope }: SessionSubscription) => served.subscribe(server, scope));
  client = await import("@lib/orchestrator/client");
  session = scope.run(() => client.useSession(manageCameras, "manage-cameras"))!;
  Boundary = (await import("@src/components/ErrorBoundary.vue")).default;
  CameraConfig = (await import("@modules/manage-cameras/CameraConfig.vue")).default;
});
afterAll(() => { scope.stop(); port1.close(); port2.close(); vi.unstubAllGlobals(); });

async function page(variant: "single" | "pair", telemetry: object = {}) {
  client.clearErrors();
  const shown = { views: { A: view, B: view }, pair, trigger_testing: false, ...telemetry };
  publish(shown);
  await vi.waitFor(() => expect(session.telemetry).toMatchObject(shown));
  const tree = await mount(Boundary, () => ({}), { default: () => h(CameraConfig, { serial: "A", variant, session }) });
  return { tree, format: () => tree.find(({ props }) => props["aria-label"] === "Pixel format")! };
}
const mounted = (node: Node): boolean => node.tag === "root" || !!node.parent?.children.includes(node) && mounted(node.parent);

it.each(["single", "pair"] as const)("keeps the page, the real format and one tray entry after a refused format (%s)", async (variant) => {
  const { format } = await page(variant), select = format();
  select.options[1].selected = true;
  select.listeners.change({ target: select });
  await refused();
  expect(mounted(select)).toBe(true);
  expect(select.selectedIndex).toBe(0);
  expect(select.props.disabled).toBeFalsy();
  expect(client.errorTray.map(({ message, count }) => [message, count])).toEqual([[expect.stringContaining("access-denied"), 1]]);
});

it("keeps the page after a refused Unify", async () => {
  const { tree } = await page("pair", { pair: { ...pair, divergent: ["pixel_format"] } });
  const button = tree.find(({ props }) => props.title?.startsWith("Copy the left"))!;
  button.props.onClick({ detail: 1 });
  await refused();
  expect(mounted(button)).toBe(true);
  expect(button.props.disabled).toBeFalsy();
});

it.each(["single", "pair"] as const)("offers no format while the triggers are tested (%s)", async (variant) => {
  expect((await page(variant, { trigger_testing: true })).format().props.disabled).toBe(true);
});
