import { setImmediate as turn } from "node:timers/promises";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PixelIngressControl, PixelIngressOutput } from "@orchestrator/pixel-ingress";
import { startPixelPump } from "@orchestrator/pixel-pump";
import type { VisionInit } from "@orchestrator/vision-worker-protocol";

const transport = vi.hoisted(() => ({
  receive: undefined as ((message: PixelIngressOutput) => void) | undefined,
  post: vi.fn<(message: PixelIngressControl) => void>(),
}));
vi.mock("node:worker_threads", () => ({
  Worker: class {
    on(event: string, receive: (message: PixelIngressOutput) => void) {
      if (event === "message") transport.receive = receive;
    }
    postMessage(message: PixelIngressControl) {
      transport.post(message);
    }
    async terminate() { return 0; }
  },
}));

const init: VisionInit = {
  kind: "init", readerPath: "fake.node",
  pipes: [{ role: "L", shmName: "fake-shm", channels: 4, width: 1, height: 1, bytesPerFrame: 4 }],
  params: { kind: "ring", enabled: true, roles: { L: { enabled: true, profileRevision: 1 } } },
};

function frame(seq: bigint, epoch = 0): PixelIngressOutput {
  return { kind: "frame", buffer: new ArrayBuffer(1), epoch,
    source: { seq, gen: 1, retries: 0, width: 1, height: 1, originX: 0, originY: 0, meta: {} },
    range: { low: 0, high: 0 }, queuedAt: process.hrtime.bigint(), readMs: 0, preprocessMs: 0, leased: 1 };
}

function attach() {
  let ready = false;
  const process = vi.fn(async () => {});
  const closed = vi.fn(() => pump.close());
  const pump = startPixelPump(init, "fake-worker.js", {
    ready: () => ready, process, closed, overwritten: vi.fn(), error: vi.fn(),
  });
  return {
    ...pump, process, closed,
    allowResult() { ready = true; pump.resume(); },
    receive(message: PixelIngressOutput) { transport.receive!(message); },
  };
}

describe("Pixels ingress epoch and drain", () => {
  beforeEach(() => transport.post.mockClear());

  it("drains retained frames in sequence after EOF", async () => {
    const pump = attach();
    pump.receive(frame(11n));
    pump.receive(frame(12n));
    pump.receive({ kind: "closed" });
    expect(pump.process).not.toHaveBeenCalled();
    pump.allowResult();
    await turn();
    await turn();
    expect(pump.process).toHaveBeenNthCalledWith(1, expect.objectContaining({ seq: 11 }), expect.anything(), expect.any(Number));
    expect(pump.process).toHaveBeenNthCalledWith(2, expect.objectContaining({ seq: 12 }), expect.anything(), expect.any(Number));
    expect(pump.closed).toHaveBeenCalledTimes(1);
  });

  it("discards retained previous-epoch frames even after EOF", async () => {
    const pump = attach();
    pump.receive(frame(11n));
    pump.receive({ kind: "closed" });
    pump.update({ roles: { L: { enabled: true, profileRevision: 2 } } });
    pump.allowResult();
    await turn();
    expect(pump.process).not.toHaveBeenCalled();
    expect(pump.closed).toHaveBeenCalledTimes(1);
    expect(transport.post).not.toHaveBeenCalled();
  });
});
