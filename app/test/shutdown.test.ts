import { describe, expect, it } from "vitest";
import { createShutdown, type ShutdownDeps } from "../electron/shutdown";

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

function harness(over: Partial<ShutdownDeps> = {}) {
  const events: string[] = [];
  const deps: ShutdownDeps = {
    confirmExports: async () => { events.push("confirm"); return true; },
    begin: async (next) => { events.push(`begin:${next}`); },
    closeWindows: async () => { events.push("windows"); },
    releaseHardware: async () => { events.push("hardware"); return true; },
    stopServices: async () => { events.push("services"); },
    standDownWatchdog: () => events.push("standDown"),
    reportUnreleased: async () => { events.push("unreleased"); },
    finish: (next) => events.push(`finish:${next}`),
    servicesMs: 20,
    ...over,
  };
  return { events, run: createShutdown(deps) };
}

describe("shutdown", () => {
  it("runs confirm, windows, hardware and services, then stands the watchdog down", async () => {
    const h = harness();
    expect(await h.run("quit")).toBe("released");
    expect(h.events).toEqual(["confirm", "begin:quit", "windows", "hardware", "services", "standDown", "finish:quit"]);
  });

  it("does nothing when the user keeps the exports", async () => {
    const h = harness({ confirmExports: async () => false });
    expect(await h.run("quit")).toBe("cancelled");
    expect(h.events).toEqual([]);
    expect(await h.run("quit")).toBe("cancelled");
  });

  it("keeps the watchdog armed when hardware is not proven released", async () => {
    const h = harness({ releaseHardware: async () => false });
    expect(await h.run("relaunch")).toBe("unreleased");
    expect(h.events).not.toContain("standDown");
    expect(h.events.slice(-2)).toEqual(["unreleased", "finish:relaunch"]);
  });

  it("starts hardware release without waiting for services", async () => {
    const services = deferred<void>();
    const events: string[] = [];
    const h = harness({
      stopServices: () => { events.push("services:start"); return services.promise; },
      releaseHardware: async () => { events.push("hardware"); return true; },
      servicesMs: 10_000,
    });
    const done = h.run("quit");
    await new Promise((r) => setTimeout(r, 0));
    expect(events).toEqual(["hardware", "services:start"]);
    services.resolve();
    expect(await done).toBe("released");
  });

  it("bounds a hung service stop", async () => {
    const h = harness({ stopServices: () => new Promise(() => {}) });
    expect(await h.run("quit")).toBe("released");
    expect(h.events.at(-1)).toBe("finish:quit");
  });

  it("finishes even when a step throws, without standing the watchdog down", async () => {
    const h = harness({ closeWindows: async () => { throw new Error("x"); } });
    expect(await h.run("quit")).toBe("unreleased");
    expect(h.events).not.toContain("standDown");
    expect(h.events.at(-1)).toBe("finish:quit");
  });

  it("is single-flight once started", async () => {
    const hw = deferred<boolean>();
    const h = harness({ releaseHardware: () => hw.promise });
    const a = h.run("quit");
    const b = h.run("relaunch");
    hw.resolve(true);
    expect(await a).toBe("released");
    expect(await b).toBe("released");
    expect(h.events.filter((e) => e.startsWith("finish"))).toEqual(["finish:quit"]);
  });
});
