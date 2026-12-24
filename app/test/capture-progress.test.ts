// What a capture sends to the alert tray: its failures, never its progress.

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { onReport } from "@orchestrator/diagnostics";
import { createCaptureNode, type CaptureNodeHandle } from "@orchestrator/capture-node";
import type { CaptureOut } from "@orchestrator/capture-worker";

const worker = vi.hoisted(() => ({ send: (_message: unknown): void => {} }));
vi.mock("node:worker_threads", () => ({
  isMainThread: true,
  parentPort: null,
  workerData: null,
  Worker: class {
    on(name: string, handler: (message: unknown) => void) { if (name === "message") worker.send = handler; }
    postMessage() {}
    async terminate() { return 0; }
  },
}));

const tray = vi.fn();
let node: CaptureNodeHandle;
const send = (message: CaptureOut) => worker.send(message);

beforeEach(() => {
  tray.mockClear();
  onReport(tray);
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  node = createCaptureNode({
    id: "capture/progress-test",
    graphInputs: { left: "L", right: "R" },
    acquireStreams: () => ({ streams: {}, release: () => {} }),
  });
});

afterEach(async () => {
  await node.stop();
  onReport(() => {});
  vi.restoreAllMocks();
});

it("logs progress without raising an alert", () => {
  send({ type: "progress", runId: 1, delivered: { left: 2, right: 1 }, expected: 5 });
  expect(console.info).toHaveBeenCalledWith(expect.stringContaining("left 2/5, right 1/5"));
  expect(tray).not.toHaveBeenCalled();
});

it("raises a worker failure as an error", () => {
  send({ type: "error", message: "out of memory" });
  expect(tray).toHaveBeenCalledWith("capture-node", "out of memory", "error");
});
