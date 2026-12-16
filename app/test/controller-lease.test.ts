// Copyright (c) 2026 Yuxuan Zhang. MIT license.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ControllerState } from "core/Controller";

const link = vi.hoisted(() => ({
  state: { enabled: false, owner: 0, run: 0, lastDisarm: 0 },
  stateReads: 0,
  noReply: false,
  onState: null as ((state: ControllerState) => void) | null,
}));

vi.mock("core/Controller", async importOriginal => {
  const original = await importOriginal<typeof import("core/Controller")>();
  class Device {
    connected = true;
    verifyVersion = vi.fn(async () => ({ major: 3, minor: 0, patch: 0 }));
    set = vi.fn(async (prop, arg) => {
      if (prop === original.Protocol.System.Enable) link.state.enabled = arg;
      return arg;
    });
    get = vi.fn(async (prop) => {
      if (prop !== original.Protocol.System.State) throw new Error("Unexpected property");
      link.stateReads++;
      if (link.noReply) return new Promise(() => {});
      return { ...link.state };
    });
    release = vi.fn(() => { this.connected = false; });
    onClosed = vi.fn();
    fireAndForget = vi.fn();
    onPush = vi.fn((prop, cb) => {
      if (prop === original.Protocol.System.State) link.onState = cb;
    });
  }
  return { ...original, Device };
});

import { Protocol } from "core/Controller";
import { Controller } from "@orchestrator/controller";

const intervalMs = Protocol.Limits.LEASE_US / 4000;

describe("Controller v3 lease", () => {
  let controller: Controller;
  afterEach(() => {
    controller?.release();
    link.state = { enabled: false, owner: 0, run: 0, lastDisarm: 0 };
    link.stateReads = 0;
    link.noReply = false;
    link.onState = null;
    vi.useRealTimers();
  });

  async function enable() {
    vi.useFakeTimers();
    controller = new Controller({ path: "/dev/test" } as never);
    await controller.ready;
    await controller.enable();
  }

  it("renews only while armed and accepts an autonomous disarm push", async () => {
    await enable();
    const disarmed = vi.fn();
    controller.onDisarmed(disarmed);
    expect(link.stateReads).toBe(1);
    await vi.advanceTimersByTimeAsync(3 * intervalMs);
    expect(link.stateReads).toBe(4);
    link.state = { enabled: false, owner: 0, run: 0, lastDisarm: 2 };
    link.onState!(link.state);
    expect(controller.enabled).toBe(false);
    expect(controller.state?.lastDisarm).toBe(2);
    expect(disarmed).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(4 * intervalMs);
    expect(link.stateReads).toBe(4);
  });

  it("stops renewing after a missed response and invokes the disarm path", async () => {
    await enable();
    const disarmed = vi.fn();
    controller.onDisarmed(disarmed);
    link.noReply = true;
    await vi.advanceTimersByTimeAsync(3 * intervalMs);
    expect(disarmed).toHaveBeenCalledOnce();
    expect(controller.enabled).toBe(true);
    expect(controller.updatePose({ left: { x: 1, y: 2 }, right: { x: 3, y: 4 } })).toBe(false);
    expect(link.stateReads).toBe(2);
    await vi.advanceTimersByTimeAsync(5 * intervalMs);
    expect(link.stateReads).toBe(2);
  });
});
