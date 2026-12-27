import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  JANITOR_DEADLINE_MS,
  disableMems,
  quiesceCameras,
  readState,
  runWatchdog,
  type MemsDevice,
  type StateRead,
  type WatchdogDeps,
} from "../orchestrator/janitor";

const DEFAULT = { vendorId: "16c0", productId: "0483" };

function fakeMems(opts: {
  ports: { path: string; vendorId?: string; productId?: string }[];
  failures?: Record<string, number>;
  silent?: string[];
  version?: "ok" | "mismatch" | "reject";
  realTimers?: boolean;
}) {
  const events: string[] = [];
  const failures = { ...(opts.failures ?? {}) };
  return {
    events,
    deps: {
      listPorts: async () => opts.ports,
      open: (path: string): MemsDevice => ({
        verifyVersion: async () => {
          if (opts.version === "reject") throw new Error("REJ");
          return { compatible: opts.version !== "mismatch" };
        },
        disable: async () => {
          if (opts.silent?.includes(path)) {
            events.push(`silent:${path}`);
            return new Promise<void>(() => {});
          }
          if ((failures[path] ?? 0) > 0) {
            failures[path]!--;
            events.push(`fail:${path}`);
            throw new Error("timeout");
          }
          events.push(`disable:${path}`);
        },
        release: () => events.push(`release:${path}`),
      }),
      sleep: opts.realTimers ? undefined : async () => {},
    },
  };
}

describe("janitor cameras", () => {
  const order: string[] = [];
  function camera(serial: string, refuses: "free" | "stop" | null = null) {
    const features: Record<string, string> = { TriggerSelector: "FrameStart", ExposureMode: "TriggerWidth", TriggerMode: "On", TriggerOverlap: "ReadOut" };
    const events: string[] = [];
    const say = (what: string) => { events.push(what); order.push(`${serial} ${what}`); };
    return {
      serial, features, events,
      isFeatureAvailable: (name: string) => name in features,
      getFeature: (name: string) => features[name]!,
      setFeature: (name: string, value: string) => { features[name] = value; },
      setExposureMode: (mode: string) => { features.ExposureMode = mode; return true; },
      clearTriggers: () => {
        if (refuses === "free") throw new Error("refused");
        say("free");
        features.TriggerMode = "Off";
      },
      stopAcquisition: () => {
        if (refuses === "stop") throw new Error("busy");
        say("stop");
      },
      release: () => say("release"),
    };
  }

  it("stops every camera, then turns the triggers off; one that keeps its own is still stopped", async () => {
    order.length = 0;
    const [a, b] = [camera("A"), camera("B", "free")];
    expect(await quiesceCameras(Promise.resolve(), async () => [a, b] as never)).toBeNull();
    expect(order.slice(0, 3)).toEqual(["A stop", "B stop", "A free"]);
    expect(a.events).toEqual(["stop", "free", "release"]);
    expect(a.features).toMatchObject({ TriggerMode: "Off", ExposureMode: "Timed" });
    expect(b.events).toEqual(["stop", "release"]);
  });

  it("leaves the trigger of a camera that did not stop", async () => {
    const [a, b] = [camera("A", "stop"), camera("B")];
    expect(await quiesceCameras(Promise.resolve(), async () => [a, b] as never)).toBe("camera A: busy");
    expect(a.events).toEqual(["release"]);
    expect(a.features.TriggerMode).toBe("On");
    expect(b.events).toEqual(["stop", "free", "release"]);
  });
});

describe("janitor MEMS disable", () => {
  it("disables every matching port, not only the first", async () => {
    const m = fakeMems({ ports: [{ path: "/a", ...DEFAULT }, { path: "/b", ...DEFAULT }, { path: "/c" }] });
    expect(await disableMems(m.deps, [])).toBeNull();
    expect(m.events.filter((e) => e.startsWith("disable"))).toEqual(["disable:/a", "disable:/b"]);
  });

  it("includes a recorded non-default port", async () => {
    const m = fakeMems({ ports: [{ path: "/custom", vendorId: "1234", productId: "5678" }] });
    expect(await disableMems(m.deps, ["/custom"])).toBeNull();
    expect(m.events).toContain("disable:/custom");
  });

  it("disables even when the firmware version mismatches or the check fails", async () => {
    for (const version of ["mismatch", "reject"] as const) {
      const m = fakeMems({ ports: [{ path: "/a", ...DEFAULT }], version });
      expect(await disableMems(m.deps, [])).toBeNull();
      expect(m.events).toContain("disable:/a");
    }
  });

  it("retries a failed disable and releases each attempt", async () => {
    const m = fakeMems({ ports: [{ path: "/a", ...DEFAULT }], failures: { "/a": 2 } });
    expect(await disableMems(m.deps, [])).toBeNull();
    expect(m.events).toEqual(["fail:/a", "release:/a", "fail:/a", "release:/a", "disable:/a", "release:/a"]);
  });

  it("a silent port neither blocks the other port nor outlasts the deadline", async () => {
    vi.useFakeTimers();
    try {
      const m = fakeMems({
        ports: [{ path: "/silent", ...DEFAULT }, { path: "/b", ...DEFAULT }],
        silent: ["/silent"],
        realTimers: true,
      });
      let result: string | null | undefined;
      void disableMems(m.deps, []).then((r) => (result = r));
      await vi.advanceTimersByTimeAsync(0);
      expect(m.events).toContain("disable:/b");
      await vi.advanceTimersByTimeAsync(JANITOR_DEADLINE_MS - 1);
      expect(result).toBe("controller on /silent: no answer in 1000 ms");
      expect(m.events.filter((e) => e === "silent:/silent")).toHaveLength(3);
      expect(m.events.filter((e) => e === "release:/silent")).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports failure once the retries are spent", async () => {
    const m = fakeMems({ ports: [{ path: "/a", ...DEFAULT }], failures: { "/a": 99 } });
    expect(await disableMems(m.deps, [])).toMatch(/^controller on \/a: /);
  });

  it("succeeds with nothing to disable", async () => {
    const m = fakeMems({ ports: [] });
    expect(await disableMems(m.deps, ["/gone"])).toBeNull();
  });
});

describe("watchdog state file", () => {
  const dir = mkdtempSync(join(tmpdir(), "janitor-test-"));

  it("distinguishes absent, unreadable and present", () => {
    expect(readState(join(dir, "missing.json")).kind).toBe("absent");
    const torn = join(dir, "torn.json");
    writeFileSync(torn, '{"mainPid": 12');
    expect(readState(torn).kind).toBe("unreadable");
    const empty = join(dir, "empty.json");
    writeFileSync(empty, "");
    expect(readState(empty).kind).toBe("unreadable");
    const ok = join(dir, "ok.json");
    writeFileSync(ok, JSON.stringify({ mainPid: 1, orchestratorPids: [2], serialPaths: ["/a"] }));
    expect(readState(ok)).toEqual({
      kind: "present",
      state: { mainPid: 1, watchdogPid: undefined, orchestratorPids: [2], serialPaths: ["/a"] },
    });
  });
});

function watchdog(script: StateRead[], mainAliveFor: number, quiesced = true) {
  const events: string[] = [];
  let reads = 0;
  let polls = 0;
  const deps: WatchdogDeps = {
    statePath: "/state",
    mainPid: 1,
    readState: () => script[Math.min(reads++, script.length - 1)]!,
    pidAlive: () => polls < mainAliveFor,
    sleep: async () => { polls++; },
    waitForOrphanGone: async (pid) => { events.push(`orphan:${pid}`); },
    quiesce: async (paths) => { events.push(`quiesce:${paths.join(",")}`); return quiesced ? null : { mirrors: "late" }; },
    removeState: () => events.push("remove"),
    markUnreleased: (failure) => events.push(`marker:${failure.mirrors}`),
    clearUnreleased: () => events.push("clear"),
  };
  return { deps, events };
}

const present = (pids: number[], serialPaths: string[] = []): StateRead =>
  ({ kind: "present", state: { mainPid: 1, orchestratorPids: pids, serialPaths } });

describe("watchdog loop", () => {
  it("stands down when the state file is absent", async () => {
    const w = watchdog([present([5]), { kind: "absent" }], 99);
    expect(await runWatchdog(w.deps)).toBe("stood-down");
    expect(w.events).toEqual([]);
  });

  it("keeps guarding across an unreadable read", async () => {
    const w = watchdog([present([5], ["/a"]), { kind: "unreadable" }, { kind: "unreadable" }], 2);
    expect(await runWatchdog(w.deps)).toBe("quiesced");
    expect(w.events).toEqual(["orphan:5", "quiesce:/a", "clear", "remove"]);
  });

  it("treats a clean delete racing main's exit as a stand-down", async () => {
    const w = watchdog([present([5]), { kind: "absent" }], 0);
    expect(await runWatchdog(w.deps)).toBe("stood-down");
    expect(w.events).toEqual([]);
  });

  it("leaves a marker for the next launch when quiescence fails", async () => {
    // A simulated quiescence failure: its log line is asserted here, not printed into the run.
    const logged = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const w = watchdog([present([5], ["/a"])], 0, false);
      expect(await runWatchdog(w.deps)).toBe("failed");
      expect(w.events).toEqual(["orphan:5", "quiesce:/a", "marker:late", "remove"]);
      expect(logged).toHaveBeenCalledWith("[janitor] watchdog quiescence FAILED");
    } finally {
      logged.mockRestore();
    }
  });

  it("quiesces against the latest pids after main dies", async () => {
    const w = watchdog([present([5]), present([6, 7]), present([6, 7])], 1);
    expect(await runWatchdog(w.deps)).toBe("quiesced");
    expect(w.events).toEqual(["orphan:6", "orphan:7", "quiesce:", "clear", "remove"]);
  });
});
