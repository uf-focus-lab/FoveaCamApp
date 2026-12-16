import { beforeEach, describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({
  active: null as any,
  constructed: vi.fn(),
  release: vi.fn(),
  matched: vi.fn(),
}));
vi.mock("@orchestrator/controller", () => ({
  activeController: () => mock.active,
  setActiveController: vi.fn(),
  Controller: class {
    static match = mock.matched;
    release = mock.release;
    get ready() { return Promise.reject(new Error("LPF mismatch")); }
    constructor() { mock.constructed(); }
  },
}));

import { controllerSession } from "@orchestrator/sessions/controller";
import { ServerSession } from "@orchestrator/runtime";
import { mirrorLink } from "@modules/mirror-link/contract";

beforeEach(() => {
  mock.active = null;
  mock.constructed.mockClear();
  mock.matched.mockClear();
});

it("releases the serial port on a failed controller startup", async () => {
  mock.matched.mockResolvedValueOnce({ path: "/dev/fake-failed-startup" });
  await expect(controllerSession().agentCommand("connect", null)).rejects.toThrow("LPF mismatch");
  expect(mock.release).toHaveBeenCalledTimes(1);
});

it("discovers and dispatches MirrorLink stopScan as a supported void command", async () => {
  const session = new ServerSession("mirror-link", mirrorLink);
  const stop = vi.fn(async () => {});
  session.command("stopScan", stop);
  const metadata = (session.agentSnapshot() as any).metadata.commands.stopScan;
  expect(metadata.argument).toEqual({ type: "null" });
  expect(metadata.result).toEqual({ type: "null" });
  await session.agentCommand("stopScan", undefined);
  expect(stop).toHaveBeenCalledTimes(1);
});

describe("read-only controller getInfo command", () => {
  it("advertises a supported void argument and string result", () => {
    const session = controllerSession();
    const metadata = (session.agentSnapshot() as any).metadata.commands.getInfo;
    expect(metadata.argument).toEqual({ type: "null" });
    expect(metadata.result).toEqual({ type: "string" });
    expect((session.agentSnapshot() as any).active).toBe(false);
  });

  it("reads the existing device once and returns a primitive string without activation or writes", async () => {
    const read = vi.fn(async () => Object("FoveaCam Duo Controller"));
    const writes = {
      enable: vi.fn(), disable: vi.fn(), setBias: vi.fn(), setLPF: vi.fn(),
    };
    mock.active = { get info() { return read(); }, ...writes };
    const session = controllerSession();
    const result = await session.agentCommand("getInfo", undefined);
    expect(result).toBe("FoveaCam Duo Controller");
    expect(typeof result).toBe("string");
    expect(read).toHaveBeenCalledTimes(1);
    for (const write of Object.values(writes)) expect(write).not.toHaveBeenCalled();
    expect(mock.constructed).not.toHaveBeenCalled();
    expect(mock.matched).not.toHaveBeenCalled();
    expect((session.agentSnapshot() as any).active).toBe(false);
  });

  it("rejects an absent controller without connecting one", async () => {
    const session = controllerSession();
    await expect(session.agentCommand("getInfo", null)).rejects.toThrow("Controller not connected");
    expect(mock.constructed).not.toHaveBeenCalled();
    expect(mock.matched).not.toHaveBeenCalled();
  });

  it("propagates the existing device's read failure without retrying", async () => {
    const failure = new Error("Controller not connected");
    const read = vi.fn(async () => { throw failure; });
    mock.active = { get info() { return read(); } };
    await expect(controllerSession().agentCommand("getInfo", undefined)).rejects.toBe(failure);
    expect(read).toHaveBeenCalledTimes(1);
    expect(mock.constructed).not.toHaveBeenCalled();
  });

  it("rejects arguments before touching the active device", () => {
    const read = vi.fn();
    mock.active = { get info() { return read(); } };
    expect(() => controllerSession().agentCommand("getInfo", {})).toThrow(/expected null/);
    expect(read).not.toHaveBeenCalled();
  });
});
