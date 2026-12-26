// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The controller wrapper over a fake Device: the connect handshake, enable
// always asking for the lifted profile, the grant, disarm reasons, bias and
// close.

import { describe, expect, it, vi } from "vitest";
import type { ControllerState, Device, EnableReply } from "core/Controller";
import { Controller, REQUESTED_PROFILE, biasCode, biasVolts } from "@orchestrator/controller";

function fakeDevice(overrides: Record<string, unknown> = {}) {
  const handlers: {
    state?: (s: ControllerState) => void;
    closed?: (reason: string) => void;
  } = {};
  let reply: EnableReply = { enabled: true, profile: "lifted", grant: "granted" } as EnableReply;
  const state = { enabled: true, disarm: "none", safeMode: false, bias: 29491 } as unknown as ControllerState;
  const device = {
    connected: true,
    stats: { txBytes: 1, rxBytes: 2, txPackets: 3, rxPackets: 4 },
    verifyVersion: vi.fn(async () => ({ major: 4, minor: 3, patch: 0 })),
    state: vi.fn(async () => state),
    enable: vi.fn(async () => reply),
    disable: vi.fn(async () => ({ enabled: false, profile: "baseline", grant: "notRequested" })),
    setBias: vi.fn(async (code: number) => code),
    setLogLevel: vi.fn(async (level: string) => level),
    onState: vi.fn((cb: (s: ControllerState) => void) => (handlers.state = cb)),
    onFault: vi.fn(),
    onLog: vi.fn(),
    onClosed: vi.fn((cb: (reason: string) => void) => (handlers.closed = cb)),
    close: vi.fn(),
  };
  Object.assign(device, overrides);
  return {
    device,
    handlers,
    setReply(next: Partial<EnableReply>) {
      reply = { ...reply, ...next } as EnableReply;
    },
  };
}

async function connected(fake = fakeDevice()) {
  const c = new Controller({ path: "/dev/fake", serialNumber: "SN" } as never, { device: fake.device as unknown as Device });
  await c.ready;
  return { c, ...fake };
}

describe("Controller", () => {
  it("verifies the version, disables a surviving enable and sets the log level on connect", async () => {
    const { c, device } = await connected();
    expect(device.verifyVersion).toHaveBeenCalledOnce();
    expect(device.disable).toHaveBeenCalledOnce();
    expect(device.setLogLevel).toHaveBeenCalledWith("INFO");
    expect(c.enabled).toBe(false);
    expect(c.firmware).toEqual({ major: 4, minor: 3, patch: 0 });
    expect(c.port).toBe("/dev/fake");
    expect(c.serialNumber).toBe("SN");
  });

  it("fails to connect on a version mismatch", async () => {
    const fake = fakeDevice({ verifyVersion: vi.fn(async () => { throw new Error("Firmware 3.4.0 does not match 4.3.0"); }) });
    const c = new Controller({ path: "/dev/fake" } as never, { device: fake.device as unknown as Device });
    await expect(c.ready).rejects.toThrow(/does not match/);
  });

  it("asks for baseline when requested", async () => {
    const { c, device, setReply } = await connected();
    setReply({ profile: "baseline", grant: "notRequested" });
    await c.enable("baseline");
    expect(device.enable).toHaveBeenCalledWith({ profile: "baseline" });
    expect(c.grant.profile).toBe("baseline");
  });

  it("asks for the lifted profile by default and keeps the grant", async () => {
    const { c, device, setReply } = await connected();
    const grants: unknown[] = [];
    c.onGrant(g => grants.push(g));
    await c.enable();
    expect(device.enable).toHaveBeenCalledWith({ profile: REQUESTED_PROFILE });
    expect(REQUESTED_PROFILE).toBe("lifted");
    expect(c.grant).toEqual({ profile: "lifted", grant: "granted" });
    setReply({ profile: "baseline", grant: "noMirrorRecord" });
    await c.enable();
    await c.enable();
    expect(c.grant).toEqual({ profile: "baseline", grant: "noMirrorRecord" });
    expect(grants).toHaveLength(2);
  });

  it("reads enabled from the moment ENABLE is sent", async () => {
    let answer!: (r: EnableReply) => void;
    const { c } = await connected(fakeDevice({
      enable: vi.fn(() => new Promise<EnableReply>(res => (answer = res))),
    }));
    const pending = c.enable();
    expect(c.enabled).toBe(true);
    answer({ enabled: true, profile: "lifted", grant: "granted" } as EnableReply);
    await pending;
  });

  it("keeps enabled after a DISABLE whose reply lands behind a newer ENABLE", async () => {
    let answerDisable!: () => void;
    const { c, device } = await connected();
    await c.enable();
    device.disable.mockImplementationOnce(() => new Promise(res => (answerDisable = () => res({} as never))));
    const disabling = c.disable();
    await c.enable();
    answerDisable();
    await disabling;
    expect(c.enabled).toBe(true);
  });

  it("tells listeners of every acknowledged disable and autonomous disarm", async () => {
    const { c, handlers } = await connected();
    let disabled = 0;
    c.onDisabled(() => disabled++);
    await c.enable();
    await c.disable();
    expect(disabled).toBe(1);
    await c.enable();
    handlers.state!({ enabled: false, disarm: "watchdog", safeMode: false, bias: 0 } as unknown as ControllerState);
    expect(disabled).toBe(2);
  });

  it("reports an autonomous disarm once with its reason", async () => {
    const { c, handlers } = await connected();
    const reasons: string[] = [];
    c.onDisarmed(r => reasons.push(r));
    await c.enable();
    handlers.state!({ enabled: false, disarm: "lease", safeMode: false, bias: 0 } as unknown as ControllerState);
    handlers.state!({ enabled: false, disarm: "lease", safeMode: false, bias: 0 } as unknown as ControllerState);
    expect(reasons).toEqual(["lease"]);
    expect(c.enabled).toBe(false);
    expect(c.state?.disarm).toBe("lease");
  });

  it("converts bias between volts and DAC codes", async () => {
    expect(biasVolts(biasCode(90))).toBeCloseTo(90, 2);
    expect(() => biasCode(NaN)).toThrow(RangeError);
    const { c, device } = await connected();
    expect(c.bias).toBeCloseTo(90, 2);
    expect(await c.setBias(80)).toBeCloseTo(80, 2);
    expect(device.setBias).toHaveBeenCalledWith(biasCode(80));
    expect(c.bias).toBeCloseTo(80, 2);
  });

  it("refuses commands once closed, and closes the device once", async () => {
    const { c, device } = await connected();
    c.close();
    c.close();
    expect(device.close).toHaveBeenCalledOnce();
    expect(c.connected).toBe(false);
    await expect(c.enable()).rejects.toThrow(/not connected/);
  });

  it("tells the session when the link closes, and the output may still be on", async () => {
    const { c, handlers } = await connected();
    const closed = vi.fn();
    c.onClosed(closed);
    await c.enable();
    handlers.closed!("unplugged");
    expect(c.enabled).toBe(true);
    expect(closed).toHaveBeenCalledWith("unplugged");
  });
});
