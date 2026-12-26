// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Who energizes the MEMS drivers: every path ends disarmed, or reports that it
// could not.

import { describe, expect, it, vi } from "vitest";
import { ActuationArbiter } from "@orchestrator/actuation";
import { Controller } from "@orchestrator/controller";
import { makeFakeDevice, settle } from "./helpers/fake-device";

/** An in-order serial link whose replies can be held back. */
const mockLink = {
  stalled: false,
  queue: [] as Array<() => void>,
  enables: [] as boolean[],
  drop: () => {},
  release() {
    this.stalled = false;
    for (const reply of this.queue.splice(0)) reply();
  },
};

vi.mock("core/Controller", () => {
  class StallingDevice {
    connected = true;
    verifyVersion = async () => ({ major: 4, minor: 3, patch: 0 });
    state = async () => ({ enabled: false, disarm: "none", bias: 29490 });
    setLogLevel = async (level: string) => level;
    onState() {}
    onFault() {}
    onLog() {}
    onClosed(cb: (reason: string) => void) {
      mockLink.drop = () => { this.connected = false; cb("unplugged"); };
    }
    close() {}
    private reply<T>(enabled: boolean, value: T): Promise<T> {
      mockLink.enables.push(enabled);
      return new Promise<T>((resolve) => {
        const reply = () => resolve(value);
        if (mockLink.stalled || mockLink.queue.length) mockLink.queue.push(reply);
        else reply();
      });
    }
    enable() {
      return this.reply(true, { enabled: true, profile: "baseline", grant: "noMirrorRecord" });
    }
    disable() {
      return this.reply(false, { enabled: false, profile: "baseline", grant: "notRequested" });
    }
  }
  return {
    Device: StallingDevice,
    Protocol: { Limits: { DAC_MAX: 65535, DAC_FULL_SCALE_VOLTS: 200 } },
  };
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

  it("is not disarmed by a link lost before the DISABLE was acknowledged", async () => {
    for (const verdict of ["disarmed", "quiesce", "unbind"] as const) {
      const c = new Controller({ path: "/dev/fake-lost" } as never);
      await c.ready;
      const arbiter = new ActuationArbiter({ replyTimeoutMs: 10 });
      arbiter.bind(c);
      const lease = arbiter.acquire("visit");
      await lease.energize();
      mockLink.drop();
      void lease.release().catch(() => {});
      expect(await arbiter[verdict](), verdict).toBe(false);
      expect(await arbiter.disarmed()).toBe(false);
    }
  });

  it("is disarmed once the last lease's DISABLE is acknowledged, and not without", async () => {
    const arbiter = new ActuationArbiter({ replyTimeoutMs: 10 });
    expect(await arbiter.disarmed()).toBe(true);
    const c = makeFakeDevice();
    arbiter.bind(c);
    const lease = arbiter.acquire("visit");
    await lease.energize();
    expect(await arbiter.disarmed()).toBe(false);
    void lease.release();
    expect(await arbiter.disarmed()).toBe(true);
    const next = arbiter.acquire("visit");
    await next.energize();
    c.disable.mockImplementation(() => new Promise<void>(() => {}));
    void next.release().catch(() => {});
    expect(await arbiter.disarmed()).toBe(false);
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

  describe("within 0.5 s of the last ENABLE or disarm", () => {
    /** Refuses an ENABLE as the firmware does (`Safety.cpp`): both a power-up and the end of a
     *  disarm start the time again, and one that is on takes any. */
    const throttling = () => {
      const c = makeFakeDevice();
      let last = -Infinity;
      c.enable.mockImplementation(async () => {
        if (c.enabled) return;
        const now = performance.now();
        if (now - last < 500) throw Object.assign(new Error("ENABLE repeated too soon"), { status: "Throttled" });
        last = now;
        c.enabled = true;
      });
      c.disable.mockImplementation(async () => {
        if (c.enabled) last = performance.now();
        c.enabled = false;
      });
      const arbiter = new ActuationArbiter();
      arbiter.bind(c);
      return { c, arbiter };
    };

    it("an app opened right after another closed gets its output on, unrefused", async () => {
      const { c, arbiter } = throttling();
      const a = arbiter.acquire("app A");
      await a.energize();
      await a.release();
      await arbiter.acquire("app B").energize();
      expect(arbiter.driving).toBe(true);
      expect(c.enable).toHaveBeenCalledTimes(2);
    });

    it("the operator's off and on again takes effect after the wait", async () => {
      const { c, arbiter } = throttling();
      await arbiter.acquire("app").energize();
      await arbiter.operator(false);
      expect(arbiter.driving).toBe(false);
      await arbiter.operator(true);
      expect(arbiter.driving).toBe(true);
      expect(c.enable).toHaveBeenCalledTimes(2);
    });

    it("counts from the disarm, however long the output was on, and says that it waits", async () => {
      const { c, arbiter } = throttling();
      const told: boolean[] = [];
      arbiter.onEnabling = () => told.push(arbiter.enabling);
      const a = arbiter.acquire("app A");
      await a.energize();
      expect(told).toEqual([]);
      await new Promise((r) => setTimeout(r, 600));
      await a.release();
      await arbiter.acquire("app B").energize();
      expect(arbiter.driving).toBe(true);
      expect(c.enable).toHaveBeenCalledTimes(2);
      expect(told).toEqual([true, false]);
    });

    it("counts from a connect that found the drivers on", async () => {
      const { c, arbiter } = throttling();
      await c.enable();
      await c.disable();
      arbiter.bind(Object.assign(c, { foundOn: true }));
      await arbiter.acquire("app").energize();
      expect(arbiter.driving).toBe(true);
    });

    it("off and on again during the wait sends no early ENABLE and fails nobody", async () => {
      const { c, arbiter } = throttling();
      const a = arbiter.acquire("app A");
      await a.energize();
      await a.release();
      const refused = vi.fn();
      const energized = arbiter.acquire("app B").energize().catch(refused);
      await new Promise((r) => setTimeout(r, 20));
      const off = arbiter.operator(false).catch(refused), on = arbiter.operator(true).catch(refused);
      await Promise.all([energized, off, on]);
      expect(refused).not.toHaveBeenCalled();
      expect(arbiter.driving).toBe(true);
      expect(c.enable).toHaveBeenCalledTimes(2);
    });

    it.each(["operator", "quiesce", "release", "unbind"] as const)("%s does not wait, and no ENABLE follows", async (how) => {
      const { c, arbiter } = throttling();
      const a = arbiter.acquire("app A");
      await a.energize();
      await a.release();
      const b = arbiter.acquire("app B");
      const energized = b.energize().catch(() => "not on");
      await new Promise((r) => setTimeout(r, 20));
      const began = performance.now();
      if (how === "operator") await arbiter.operator(false);
      else if (how === "release") await b.release();
      else expect(await arbiter[how]()).toBe(true);
      expect(performance.now() - began).toBeLessThan(200);
      expect(await energized).toBe("not on");
      expect(c.enable).toHaveBeenCalledTimes(1);
    });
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
    mockLink.enables.length = 0;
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
    c.close();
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

  it.each([
    { first: "lifted", second: "baseline" },
    { first: "baseline", second: "lifted" },
  ] as const)("the output goes on $first; a lease that asks for $second later is told, and gets it the next time", async ({ first, second }) => {
    const arbiter = new ActuationArbiter();
    const c = makeFakeDevice();
    arbiter.bind(c);
    const asking = (profile: "lifted" | "baseline") => arbiter.acquire(profile, profile === "baseline" ? { profile } : {});
    const a = asking(first), b = asking(second);
    await a.energize();
    expect([a.missed, b.missed, arbiter.missed]).toEqual([null, null, null]);
    await b.energize();
    expect([a.missed, b.missed, arbiter.missed]).toEqual([null, second, second]);
    await a.release();
    expect(b.missed).toBe(second);
    expect(c.enable).toHaveBeenCalledTimes(1);
    expect(c.enable).toHaveBeenLastCalledWith(first);
    expect(c.disable).not.toHaveBeenCalled();

    await arbiter.operator(false);
    await arbiter.operator(true);
    expect(c.enable).toHaveBeenLastCalledWith(second);
    expect(arbiter.missed).toBeNull();
  });

  it("a baseline lease alone enables with baseline and disables on release", async () => {
    const arbiter = new ActuationArbiter();
    const c = makeFakeDevice();
    arbiter.bind(c);
    const study = arbiter.acquire("study", { profile: "baseline" });
    await study.energize();
    await study.energize();
    expect(c.enable).toHaveBeenCalledTimes(1);
    expect(c.enable).toHaveBeenLastCalledWith("baseline");
    await study.release();
    expect(c.disable).toHaveBeenCalledTimes(1);
    const next = arbiter.acquire("tour");
    await next.energize();
    expect(c.enable).toHaveBeenLastCalledWith("lifted");
  });
});
