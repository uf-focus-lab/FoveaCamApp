// Which rate each renderer hook states. spec: docs/spec/orchestration/pipes.md
import { effectScope, nextTick, shallowRef } from "vue";
import { expect, it, vi } from "vitest";
import type { PipeHandle, PipeSpec } from "@lib/orchestrator/pipe-contract";

const rate = shallowRef<number | undefined>(60);
vi.mock("@lib/orchestrator/display-rate", () => ({ useDisplayRate: () => rate }));
vi.mock("@lib/orchestrator/pipe-consumer", () => ({ createPipeConsumer: () => ({ start() {}, stop() {} }) }));

it("asks for every frame unless the caller only shows it, and follows the display", async () => {
  vi.stubGlobal("window", Object.assign(new EventTarget(), { foveaBridge: { onOrchestratorDown() {}, connectOrchestrator() {} } }));
  const { Hub } = await import("@orchestrator/runtime");
  const { pipeSession } = await import("@orchestrator/pipe-session");
  const { usePipeFrame, usePipeView } = await import("@lib/orchestrator/client");
  const calls: unknown[][] = [];
  const handle = (pipeId: string) => ({ pipeId, epoch: 1, shmName: "x" }) as unknown as PipeHandle;
  const broker = {
    list: () => ["a", "b"].map((id) => ({ id, spec: { id, ringDepth: 4 } as PipeSpec, epoch: 1 })),
    advertise: () => 1, drop() {},
    connect: (id: string, hz?: number) => (calls.push(["connect", id, hz]), handle(id)),
    disconnect: (id: string, _epoch?: number, hz?: number) => (calls.push(["disconnect", id, hz]), 0),
  };
  const hub = new Hub();
  hub.add(pipeSession({ broker }).session);
  const port = { onMessage: undefined as undefined | ((m: { data: unknown }) => void) };
  const renderer = {
    onmessage: null as null | ((event: { data: unknown }) => void), start() {}, close() {},
    postMessage(data: unknown) { queueMicrotask(() => port.onMessage?.({ data })); },
  };
  hub.attach({
    start() {}, close() {},
    on(event: string, listener: (m: { data: unknown }) => void) { if (event === "message") port.onMessage = listener; },
    postMessage(data: unknown) { queueMicrotask(() => renderer.onmessage?.({ data })); },
  } as unknown as Parameters<typeof hub.attach>[0]);
  const scope = effectScope();
  scope.run(() => { usePipeFrame("a"); usePipeView("b"); });
  window.dispatchEvent(Object.assign(new Event("message"), { data: "orchestrator:port", ports: [renderer] }));
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
  await settle();
  expect(calls).toEqual([["connect", "a", undefined], ["connect", "b", 60]]);
  rate.value = 120;
  await nextTick();
  await settle();
  expect(calls.slice(2)).toEqual([["connect", "b", 120], ["disconnect", "b", 60]]);
  scope.stop();
  await settle();
  expect(calls.slice(4).map((c) => c.join())).toEqual(["disconnect,a,", "disconnect,b,120"]);
  vi.unstubAllGlobals();
});
