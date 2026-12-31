// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// What a page's error boundary does with a refused command, and with everything else.
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { defineComponent, effectScope, h, nextTick, Suspense, type Component } from "vue";
import type { Session } from "@lib/orchestrator/client";
import { liveview } from "@modules/single-capture/contract";
import UiButton from "@src/ui/UiButton.vue";
import { defineSession } from "@orchestrator/runtime";
import { all, mount, type Node } from "./helpers/render-tree";
import { mounted, mountTray, serveWindow } from "./helpers/served-window";

vi.mock("@src/components/FrameView.vue", () => ({ default: { render: () => null } }));
vi.mock("@src/capture", () => ({ default: class {} }));

const served = defineSession("liveview", liveview, () => ({ commands: { refresh: async () => { throw Object.assign(new Error("access-denied"), { code: "busy" }); } } as never }));
let page: Awaited<ReturnType<typeof serveWindow>>;
let removeTray: () => void;
let session: Session<typeof liveview>;
const scope = effectScope();
let Boundary: Component, SingleCapture: Component;

beforeAll(async () => {
  served.telemetry({ ready: true });
  page = await serveWindow(served);
  session = scope.run(() => page.client.useSession(liveview, "liveview"))!;
  Boundary = (await import("@src/components/ErrorBoundary.vue")).default;
  SingleCapture = (await import("@modules/single-capture/index.vue")).default;
});
beforeEach(async () => { page.client.clearErrors(); removeTray = await mountTray(); });
afterEach(() => removeTray());
afterAll(() => { scope.stop(); page.close(); });

const inBoundary = (component: Component) => mount(Boundary, () => ({}), { default: () => h(Suspense, null, { default: () => h(component) }) });
const failed = (tree: Node[]) => all(tree[0]!).some(({ props }) => props.class === "error-boundary");

it("keeps the Single Capture page after a refused button", async () => {
  const tree = await inBoundary(SingleCapture), refresh = tree.find(({ props }) => props.title === "Look for cameras again")!;
  await page.refused(); // the page asks once by itself
  page.client.clearErrors();
  refresh.props.onClick({ detail: 1 });
  await page.refused();
  expect(mounted(refresh)).toBe(true);
});

const refusedBy = async (options?: { expected: string[] }) => {
  const tree = await inBoundary(defineComponent({ render: () => h(UiButton, { onClick: () => session.call("refresh", undefined, options) }) }));
  tree.find(({ tag }) => tag === "button")!.props.onClick({ detail: 1 });
  return tree;
};

it("shows a refused command in a window without an error tray", async () => {
  removeTray();
  await nextTick();
  const tree = await refusedBy();
  await vi.waitFor(() => expect(failed(tree)).toBe(true));
});

it("shows a refusal that its caller called expected and did not take", async () => {
  const tree = await refusedBy({ expected: ["busy"] });
  await vi.waitFor(() => expect(failed(tree)).toBe(true));
  expect(page.client.errorTray).toHaveLength(0);
});

it("shows any other error of a handler", async () => {
  const tree = await inBoundary(defineComponent({ render: () => h(UiButton, { onClick: async () => { throw new Error("a defect"); } }) }));
  tree.find(({ tag }) => tag === "button")!.props.onClick({ detail: 1 });
  await vi.waitFor(() => expect(failed(tree)).toBe(true));
});

it("shows a refused command without which the page cannot open", async () => {
  const tree = await inBoundary(defineComponent({
    async setup() {
      await session.call("refresh", undefined);
      return () => h("button");
    },
  }));
  await page.refused();
  expect(failed(tree)).toBe(true);
});
