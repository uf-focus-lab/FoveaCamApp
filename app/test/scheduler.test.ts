import { afterEach, describe, expect, it, vi } from "vitest";
import { Protocol, type CaptureArg } from "core/Controller";
import { CaptureScheduler } from "@orchestrator/scheduler";
import type { FrameOutcome } from "@orchestrator/controller";

function requester() {
  const requests: Array<{
    input: CaptureArg;
    ack(): void;
    fin(): void;
    reject(error: unknown): void;
  }> = [];
  function capture(input: CaptureArg) {
    let ack!: () => void;
    let fin!: (value: FrameOutcome) => void;
    let reject!: (error: unknown) => void;
    const accepted = new Promise<void>(resolve => { ack = resolve; });
    const completed = new Promise<FrameOutcome>((resolve, fail) => { fin = resolve; reject = fail; });
    requests.push({
      input, ack, reject,
      fin: () => fin({
        frameId: requests.length,
        tTrigger: 1n, tExposure: 2n,
        left: { x: 0, y: 0 }, right: { x: 0, y: 0 },
      }),
    });
    return Object.assign(completed, { accepted });
  }
  return { capture, requests };
}

describe("CaptureScheduler", () => {
  afterEach(() => vi.useRealTimers());

  it("keeps one capture in flight through FIN and uses the newest target for the next capture", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const { capture, requests } = requester();
    const scheduler = new CaptureScheduler({ capture });
    scheduler.setTarget({ cameras: ["L", "R"], pulseUs: 2000, settleUs: 1000, minIntervalMs: 10 });
    scheduler.start();
    expect(requests).toHaveLength(1);
    requests[0].ack();
    await vi.advanceTimersByTimeAsync(20);
    expect(requests).toHaveLength(1);
    scheduler.setTarget({ cameras: ["C"], pulseUs: 1000, minIntervalMs: 5 });
    requests[0].fin();
    await vi.advanceTimersByTimeAsync(0);
    expect(requests).toHaveLength(2);
    expect(requests[1].input).toEqual({ cameras: ["C"], pulseUs: 1000, settleUs: undefined });
    scheduler.stop();
  });

  it("waits for camera readout after FIN even if a mirror settle used up the launch interval", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const { capture, requests } = requester();
    const scheduler = new CaptureScheduler({ capture });
    scheduler.setTarget({
      cameras: ["L", "R"], pulseUs: 33031, settleUs: 2000,
      minIntervalMs: 41.781, postExposureMs: 8.75,
    });
    scheduler.start();
    requests[0].ack();
    await vi.advanceTimersByTimeAsync(50);
    requests[0].fin();
    await vi.advanceTimersByTimeAsync(7);
    expect(requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(3);
    expect(requests).toHaveLength(2);
    requests[1].ack();
    requests[1].fin();
    await scheduler.stop();
  });

  it("treats a firmware Timeout code as a timeout independently of its message", async () => {
    const { capture, requests } = requester();
    const onTimeout = vi.fn();
    const onReject = vi.fn();
    const scheduler = new CaptureScheduler({ capture, onTimeout, onReject });
    scheduler.setTarget({ cameras: ["R"], pulseUs: 20, minIntervalMs: 1 });
    scheduler.start();
    requests[0].ack();
    requests[0].reject(Object.assign(new Error("alternate wording"), { code: Protocol.RejectCode.Timeout }));
    await Promise.resolve();
    expect(onTimeout).toHaveBeenCalledOnce();
    expect(onReject).not.toHaveBeenCalled();
    scheduler.stop();
  });

  it("reports a late FIN without retrying or restoring cameras before the old capture drains", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const { capture, requests } = requester();
    const onTimeout = vi.fn();
    const scheduler = new CaptureScheduler({ capture, onTimeout, completionTimeoutMs: 20 });
    scheduler.setTarget({ cameras: ["L"], pulseUs: 2000, settleUs: 1000, minIntervalMs: 1 });
    scheduler.start();
    requests[0].ack();
    await vi.advanceTimersByTimeAsync(100);
    expect(onTimeout).toHaveBeenCalledOnce();
    expect(requests).toHaveLength(1);

    const restored = vi.fn();
    const drained = scheduler.stop().then(restored);
    await vi.advanceTimersByTimeAsync(100);
    expect(restored).not.toHaveBeenCalled();
    requests[0].fin();
    await drained;
    expect(restored).toHaveBeenCalledOnce();
    expect(requests).toHaveLength(1);
  });

  it("ignores late replies after stopping", async () => {
    const { capture, requests } = requester();
    const onAccepted = vi.fn();
    const onFrame = vi.fn();
    const scheduler = new CaptureScheduler({ capture, onFrame, onAccepted });
    scheduler.setTarget({ cameras: ["L"], pulseUs: 50, minIntervalMs: 1 });
    scheduler.start();
    const stop = scheduler.stop();
    requests[0].ack();
    requests[0].fin();
    await stop;
    expect(onAccepted).not.toHaveBeenCalled();
    expect(onFrame).not.toHaveBeenCalled();
    expect(requests).toHaveLength(1);
  });
});
