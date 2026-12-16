// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Who energizes the MEMS drivers: every path ends disarmed, or reports that it
// could not.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ControllerNode, resetControllerNodeForTest } from "@orchestrator/controller-node";
import { ActuationArbiter } from "@orchestrator/actuation";
import { resetTopologyStateForTest } from "@orchestrator/graph-topology";
import { onReport } from "@orchestrator/diagnostics";
import { StreamUpdateGate } from "@orchestrator/controller";
import { mirrorHistory } from "@orchestrator/mirror-history";
import { hostNowNs } from "@orchestrator/time-align";
import { Controller } from "@orchestrator/controller";
import { makeFakeDevice, settle } from "./helpers/fake-device";

/** An in-order serial link whose replies can be held back. */
const mockLink = {
  stalled: false,
  queue: [] as Array<() => void>,
  enables: [] as boolean[],
  release() {
    this.stalled = false;
    for (const reply of this.queue.splice(0)) reply();
  },
};

vi.mock("core/Controller", async (importOriginal) => {
  const original = await importOriginal<typeof import("core/Controller")>();
  class StallingDevice {
    connected = true;
    v2Capable = true;
    verifyVersion = async () => ({ major: 2, minor: 2, patch: 0, compatible: true });
    release() {}
    onClosed() {}
    set(prop: unknown, arg: unknown) {
      if (prop === original.Protocol.System.Enable) mockLink.enables.push(arg as boolean);
      return new Promise<unknown>((resolve) => {
        const reply = () => resolve(arg);
        if (mockLink.stalled || mockLink.queue.length) mockLink.queue.push(reply);
        else reply();
      });
    }
  }
  return { ...original, Device: StallingDevice };
});

const POSE = { left: { x: 1, y: 1 }, right: { x: 2, y: 2 } };
const ORIGIN = { left: { x: 0, y: 0 }, right: { x: 0, y: 0 } };

let node: ControllerNode;
const reports: string[] = [];

beforeEach(() => {
  node = new ControllerNode();
  reports.length = 0;
  onReport((_scope, message) => reports.push(message));
});

afterEach(() => {
  node.dispose();
  resetControllerNodeForTest();
  resetTopologyStateForTest();
  vi.restoreAllMocks();
});

describe("ControllerNode actuation", () => {
  it("disarms when the last position input closes while ENABLE is in flight", async () => {
    const c = makeFakeDevice();
    node.bindController(c as never);
    c.holdEnable();
    const input = node.openPosition("a", { initial: ORIGIN });
    input.update(POSE);
    await settle();
    expect(c.enable).toHaveBeenCalledTimes(1);

    const closing = input.close();
    await settle();
    c.enables[0]!.resolve();
    await closing;
    await settle();

    expect(c.disable).toHaveBeenCalledTimes(1);
    expect(c.enabled).toBe(false);
  });

  it("disarms when a native input closes while its ENABLE is in flight", async () => {
    const c = makeFakeDevice();
    node.bindController(c as never);
    c.holdEnable();
    const input = node.openNativePosition("n", { initial: ORIGIN, onAttach() {}, onDetach() {} });
    await settle();
    const closing = input.close();
    await settle();
    c.enables[0]!.resolve();
    await closing;
    await settle();

    expect(c.disable).toHaveBeenCalledTimes(1);
    expect(c.enabled).toBe(false);
    expect(c.createNativeMirrorSink).not.toHaveBeenCalled();
  });

  it("retries a failed disable once and keeps ownership until one is acknowledged", async () => {
    const c = makeFakeDevice();
    node.bindController(c as never);
    const a = node.openPosition("a", { initial: ORIGIN });
    a.update(POSE);
    await settle();
    c.failDisable(2);
    await a.close();
    expect(c.disable).toHaveBeenCalledTimes(2);
    expect(c.enabled).toBe(true);
    expect(reports.some((m) => /disable/i.test(m))).toBe(true);

    const b = node.openPosition("b", { initial: ORIGIN });
    b.update(POSE);
    await settle();
    await b.close();
    expect(c.disable).toHaveBeenCalledTimes(3);
    expect(c.enabled).toBe(false);
  });

  it("an operator disable stays latched until the operator enables again", async () => {
    const c = makeFakeDevice();
    node.bindController(c as never);
    const a = node.openPosition("a", { initial: ORIGIN });
    a.update(POSE);
    await settle();
    await node.operator(false);
    expect(c.enabled).toBe(false);

    const b = node.openPosition("b", { initial: ORIGIN });
    b.update(POSE);
    a.update(ORIGIN);
    await settle();
    expect(c.enable).toHaveBeenCalledTimes(1);

    await node.operator(true);
    expect(c.enabled).toBe(true);
    await a.close();
    await b.close();
    expect(c.enabled).toBe(false);
  });

  it("a trajectory run stopped by an operator disable does not re-energize the inputs", async () => {
    const c = makeFakeDevice();
    node.bindController(c as never);
    const input = node.openPosition("a", { initial: ORIGIN });
    input.update(POSE);
    await settle();
    await node.operator(false);
    node.resumeInputs();
    await settle();
    expect(c.enable).toHaveBeenCalledTimes(1);
    await input.close();
  });

  it("quiesce disables first, refuses later enables, and reports an unacknowledged disable", async () => {
    const c = makeFakeDevice();
    node.bindController(c as never);
    const input = node.openPosition("a", { initial: ORIGIN });
    input.update(POSE);
    await settle();
    c.failDisable(2);
    expect(await node.quiesce()).toBe(false);
    expect(await node.quiesce()).toBe(true);
    expect(c.enabled).toBe(false);

    const late = node.openPosition("late", { initial: ORIGIN });
    late.update(POSE);
    await settle();
    expect(c.enable).toHaveBeenCalledTimes(1);
  });

  it("unbind disables before the streams are terminated", async () => {
    const c = makeFakeDevice();
    node.bindController(c as never);
    const input = node.openPosition("a", { initial: ORIGIN });
    input.update(POSE);
    await settle();
    const order: string[] = [];
    c.disable.mockImplementation(async () => {
      order.push("disable");
      c.enabled = false;
    });
    c.streams[0]!.close.mockImplementation(async () => {
      order.push("terminate");
    });
    expect(await node.unbindController()).toBe(true);
    expect(order).toEqual(["disable", "terminate"]);
    await input.close();
  });

  it("unbind does not wait on an unanswered TERMINATE", async () => {
    const c = makeFakeDevice();
    node.bindController(c as never);
    const input = node.openPosition("a", { initial: ORIGIN });
    input.update(POSE);
    await settle();
    c.streams[0]!.close.mockImplementation(() => new Promise<void>(() => {}));
    const started = performance.now();
    await node.unbindController();
    expect(performance.now() - started).toBeLessThan(2000);
    await input.close();
  });

  it("an unplug while energized leaves quiesce unconfirmed", async () => {
    const c = makeFakeDevice();
    node.bindController(c as never);
    const input = node.openPosition("a", { initial: ORIGIN });
    input.update(POSE);
    await settle();
    c.connected = false;
    expect(await node.unbindController()).toBe(false);
    expect(await node.quiesce()).toBe(false);
    await input.close();
  });

  it("sends ENABLE again after one was rejected", async () => {
    const c = makeFakeDevice();
    node.bindController(c as never);
    c.failEnable();
    const input = node.openPosition("a", { initial: ORIGIN });
    input.update(POSE);
    await settle();
    expect(c.createStream).not.toHaveBeenCalled();
    input.update(ORIGIN);
    await settle();
    expect(c.enable).toHaveBeenCalledTimes(2);
    expect(c.createStream).toHaveBeenCalledTimes(1);
    await input.close();
  });

  it("an operator off and on re-creates the streams the firmware dropped", async () => {
    const c = makeFakeDevice();
    node.bindController(c as never);
    const input = node.openPosition("a", { initial: ORIGIN });
    input.update(POSE);
    await settle();
    await node.operator(false);
    expect(c.streams[0]!.live).toBe(false);
    expect(c.streams[0]!.close).toHaveBeenCalled();
    await node.operator(true);
    input.update(ORIGIN);
    await settle();
    expect(c.createStream).toHaveBeenCalledTimes(2);
    expect(c.streams[1]!.live).toBe(true);
    await input.close();
  });

  it("a native input opened while the operator is off attaches once switched on", async () => {
    const c = makeFakeDevice();
    node.bindController(c as never);
    await node.operator(false);
    const attached: unknown[] = [];
    const input = node.openNativePosition("n", { initial: ORIGIN, onAttach: (s) => attached.push(s), onDetach() {} });
    await settle();
    expect(c.createNativeMirrorSink).not.toHaveBeenCalled();
    await node.operator(true);
    await settle();
    expect(attached).toHaveLength(1);
    await input.close();
  });

  it("a held pose keeps its place in the mirror history up to the next step", async () => {
    const c = makeFakeDevice();
    c.createStream.mockImplementation(async (initial) => {
      const gate = new StreamUpdateGate(initial);
      const h = {
        id: c.streams.length,
        live: true,
        update: vi.fn((p: typeof POSE, o?: { force?: boolean }) => (o?.force ? (gate.force(p), true) : gate.accept(p))),
        close: vi.fn(async () => {}),
      };
      c.streams.push(h);
      return h;
    });
    node.bindController(c as never);
    const hold = { left: { x: 10, y: 0 }, right: { x: 10, y: 0 } };
    const step = { left: { x: 50, y: 0 }, right: { x: 50, y: 0 } };
    const input = node.openPosition("a", { initial: hold });
    input.update(hold);
    await settle();
    let heldNs = hostNowNs();
    for (const until = performance.now() + 60; performance.now() < until; ) {
      input.update(hold);
      heldNs = hostNowNs();
      await new Promise((r) => setTimeout(r, 2));
    }
    input.update(step);
    expect(mirrorHistory.mirrorAt(heldNs)!.left.x).toBeCloseTo(10, 0);
    await input.close();
  });

  it("the last lease out disables a device that was already on", async () => {
    const c = makeFakeDevice();
    c.enabled = true;
    node.bindController(c as never);
    const input = node.openPosition("a", { initial: ORIGIN });
    input.update(POSE);
    await settle();
    await input.close();
    expect(c.disable).toHaveBeenCalledOnce();
  });
});

describe("ActuationArbiter", () => {
  it("bounds each disable attempt", async () => {
    const arbiter = new ActuationArbiter({ replyTimeoutMs: 10 });
    const c = makeFakeDevice();
    arbiter.bind(c);
    const lease = arbiter.acquire("visit");
    await lease.energize();
    c.disable.mockImplementation(() => new Promise<void>(() => {}));
    expect(await arbiter.quiesce()).toBe(false);
    expect(c.disable).toHaveBeenCalledTimes(2);
  });

  it("bounds an unanswered ENABLE so a quiesce is not stuck behind it", async () => {
    const arbiter = new ActuationArbiter({ replyTimeoutMs: 10 });
    const c = makeFakeDevice();
    c.enable.mockImplementation(() => {
      c.enabled = true;
      return new Promise<void>(() => {});
    });
    arbiter.bind(c);
    const lease = arbiter.acquire("pose");
    await expect(lease.energize()).rejects.toThrow(/no reply/);
    expect(await arbiter.quiesce()).toBe(true);
    expect(c.disable).toHaveBeenCalledTimes(1);
  });

  it("releasing one of two idle leases does not energize", async () => {
    const arbiter = new ActuationArbiter();
    const c = makeFakeDevice();
    arbiter.bind(c);
    const a = arbiter.acquire("pose");
    arbiter.acquire("pose");
    await a.release();
    expect(c.enable).not.toHaveBeenCalled();
  });

  it("a reconnect needs a fresh energize", async () => {
    const arbiter = new ActuationArbiter();
    const first = makeFakeDevice();
    arbiter.bind(first);
    const a = arbiter.acquire("pose");
    const b = arbiter.acquire("pose");
    await a.energize();
    await b.energize();
    await arbiter.unbind();
    const second = makeFakeDevice();
    arbiter.bind(second);
    await a.release();
    expect(second.enable).not.toHaveBeenCalled();
  });

  it("operator on reports an ENABLE that was not acknowledged", async () => {
    const arbiter = new ActuationArbiter();
    const c = makeFakeDevice();
    arbiter.bind(c);
    await arbiter.acquire("pose").energize();
    await arbiter.operator(false);
    c.failEnable();
    await expect(arbiter.operator(true)).rejects.toThrow(/timeout/);
  });

  it("a released lease cannot energize", async () => {
    const arbiter = new ActuationArbiter();
    const c = makeFakeDevice();
    arbiter.bind(c);
    const lease = arbiter.acquire("pose");
    await lease.release();
    await expect(lease.energize()).rejects.toThrow();
    expect(c.enable).not.toHaveBeenCalled();
  });

  it("a late DISABLE reply after a newer ENABLE leaves the drivers possibly on", async () => {
    mockLink.stalled = false;
    mockLink.queue.length = 0;
    mockLink.enables.length = 0;
    const c = new Controller({ path: "/dev/fake-stall" } as never);
    await c.ready;
    const arbiter = new ActuationArbiter({ replyTimeoutMs: 10 });
    arbiter.bind(c);
    const a = arbiter.acquire("pose");
    await a.energize();

    mockLink.stalled = true;
    await expect(a.release()).rejects.toThrow(/did not disable/);
    const b = arbiter.acquire("pose");
    await expect(b.energize()).rejects.toThrow(/no reply/);
    mockLink.release();
    await settle();
    expect(c.enabled).toBe(true);

    await b.release();
    expect(mockLink.enables.at(-1)).toBe(false);
    expect(c.enabled).toBe(false);

    await arbiter.acquire("pose").energize();
    mockLink.enables.length = 0;
    await arbiter.operator(false);
    expect(mockLink.enables).toEqual([false]);
    c.release();
  });

  it("operator off sends DISABLE even when the device reads off", async () => {
    const arbiter = new ActuationArbiter();
    const c = makeFakeDevice();
    arbiter.bind(c);
    await arbiter.operator(false);
    expect(c.disable).toHaveBeenCalledTimes(1);
  });

  it("the last lease out rejects when the disable was not acknowledged", async () => {
    const arbiter = new ActuationArbiter({ replyTimeoutMs: 10 });
    const c = makeFakeDevice();
    arbiter.bind(c);
    const lease = arbiter.acquire("visit");
    await lease.energize();
    c.failDisable(2);
    await expect(lease.release()).rejects.toThrow(/did not disable/);
    expect(c.enabled).toBe(true);
  });

  it("a failed ENABLE is treated as possibly on and disabled when the lease ends", async () => {
    const arbiter = new ActuationArbiter();
    const c = makeFakeDevice();
    c.enable.mockImplementation(async () => {
      c.enabled = true;
      throw new Error("Request timeout");
    });
    arbiter.bind(c);
    const lease = arbiter.acquire("pose");
    await expect(lease.energize()).rejects.toThrow("Request timeout");
    await lease.release();
    expect(c.disable).toHaveBeenCalledTimes(1);
  });
});
