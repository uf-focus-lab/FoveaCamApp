// Disposable-orchestrator instance registry. The Electron fork/port/janitor
// wiring is injected, so the state machine is the testable core:
//   • fork/ack/timeout/kill transitions
//   • the ≤1-hardware-holder gate (hardware-clear withheld until the previous
//     hardware instance is confirmed dead + swept)
//   • hardware-clear emission ordering
//   • janitor on every non-clean death path; clean death skips it
// Modeled on viewer-engine.test.ts (injected-wiring manager with fake timers).

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  JANITOR_TIMEOUT_MS,
  OrchestratorInstances,
  type InstanceProc,
  type InstanceRegistryDeps,
  type InstanceView,
} from "../electron/orchestrator-instances";

/** A synchronous fake timer: `schedule` returns a token; `fire(token)` runs it. */
function fakeTimers() {
  let seq = 0;
  const pending = new Map<number, () => void>();
  return {
    schedule: (fn: () => void) => {
      const id = ++seq;
      pending.set(id, fn);
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    cancel: (t: ReturnType<typeof setTimeout>) => pending.delete(t as unknown as number),
    fire: (t: number) => {
      const fn = pending.get(t);
      pending.delete(t);
      fn?.();
    },
    pendingCount: () => pending.size,
    pendingIds: () => [...pending.keys()],
  };
}

type Harness = {
  reg: OrchestratorInstances;
  events: string[];
  procs: Map<string, FakeProc>;
  janitorResolvers: Array<(ok?: boolean) => void>;
  timers: ReturnType<typeof fakeTimers>;
  clock: { now: number };
};

interface FakeProc extends InstanceProc {
  pid: number;
}

function harness(quiesceMs = 4000, more: Partial<InstanceRegistryDeps> = {}): Harness {
  const events: string[] = [];
  const procs = new Map<string, FakeProc>();
  const janitorResolvers: Array<(ok?: boolean) => void> = [];
  const timers = fakeTimers();
  const clock = { now: 0 };
  let pid = 100;
  const deps: InstanceRegistryDeps = {
    fork: (id) => {
      events.push(`fork:${id}`);
      const proc: FakeProc = { pid: ++pid, postMessage: () => {} };
      procs.set(id, proc);
      return proc;
    },
    sendHardwareClear: (inst: InstanceView) => events.push(`clear:${inst.id}`),
    sendShutdown: (inst: InstanceView) => events.push(`shutdown:${inst.id}`),
    kill: (inst: InstanceView) => events.push(`kill:${inst.id}`),
    forceKill: (inst: InstanceView) => events.push(`sigkill:${inst.id}`),
    runJanitor: (inst: InstanceView, reason: string) => {
      events.push(`janitor:${inst.id}`);
      void reason;
      return new Promise<boolean>((r) => janitorResolvers.push((ok = true) => r(ok)));
    },
    notifyDown: (inst: InstanceView, report) => events.push(`down:${inst.id}:${report.reason}`),
    recordExit: (inst, facts) => events.push(`exit:${inst.id}:${JSON.stringify(facts)}`),
    recordSweep: (inst, ok) => events.push(`swept:${inst.id}:${ok}`),
    onHardwareAliveChange: (alive) => events.push(`alive:${alive}`),
    schedule: timers.schedule,
    cancel: timers.cancel,
    now: () => clock.now,
    quiesceMs,
    ...more,
  };
  return { reg: new OrchestratorInstances(deps), events, procs, janitorResolvers, timers, clock };
}

describe("OrchestratorInstances — the exit record", () => {
  it("starts the sweep before it tells anyone, and records its result", async () => {
    const h = harness();
    const a = h.reg.open("manual-control");
    h.events.length = 0;
    h.reg.onExit(a.id, 6);
    expect(h.events).toEqual([
      `janitor:${a.id}`, `down:${a.id}:crash`, "alive:false",
      `exit:${a.id}:{"acked":false,"reaped":false,"code":6}`,
    ]);
    h.janitorResolvers[0]!(false);
    await new Promise((resolve) => setImmediate(resolve));
    expect(h.events.at(-1)).toBe(`swept:${a.id}:false`);
  });

  it("tells an ack from a reap", () => {
    const h = harness();
    const facts = (end: (id: string) => void) => {
      const { id } = h.reg.open("manual-control");
      h.reg.teardown(id);
      end(id);
      h.reg.onExit(id, null);
      return JSON.parse(h.events.findLast((e) => e.startsWith(`exit:${id}:`))!.slice(`exit:${id}:`.length));
    };
    expect(facts((id) => h.reg.onAck(id))).toEqual({ acked: true, reaped: false, code: null });
    expect(facts(() => h.timers.fire(h.timers.pendingIds()[0]!))).toEqual({ acked: false, reaped: true, code: null });
  });
});

describe("OrchestratorInstances — sweeps after a failed one", () => {
  it("a new app waits for a retry at the rig, not for its result", async () => {
    let sweeping = true;
    const h = harness(4000, { sweeping: () => sweeping });
    const a = h.reg.open("manual-control");
    expect(h.reg.get(a.id)!.hardwareCleared).toBe(false);
    sweeping = false;
    h.reg.tryGrantHardware();
    expect(h.reg.get(a.id)!.hardwareCleared).toBe(true);
  });

  it("a retry that confirms releases the instance that owed it", async () => {
    const h = harness();
    const a = h.reg.open("manual-control");
    h.reg.onExit(a.id, 9);
    h.janitorResolvers[0]!(false);
    await new Promise((resolve) => setImmediate(resolve));
    expect(h.reg.allReleased()).toBe(false);
    h.reg.confirmReleased();
    expect(h.reg.allReleased()).toBe(true);
  });
});

describe("OrchestratorInstances — fork + hardware-clear", () => {
  it("forks and clears the first hardware instance immediately (no prior holder)", () => {
    const h = harness();
    const inst = h.reg.open("manual-control");
    expect(inst.hardwareCleared).toBe(true);
    expect(h.events).toEqual(["fork:hw-1", "clear:hw-1", "alive:true"]);
  });
});

describe("OrchestratorInstances — ≤1-hardware gate + hardware-clear ordering", () => {
  it("withholds hardware-clear from the new instance until the old one is DEAD + swept", () => {
    const h = harness();
    const a = h.reg.open("manual-control"); // hw-1 cleared immediately
    h.reg.claimWindow(a.id, "app-1");
    h.events.length = 0;

    // Switch: outgoing drains, new instance forks (deferred).
    h.reg.teardown(a.id);
    const b = h.reg.open("manual-control");
    h.reg.claimWindow(b.id, "app-2");
    // b forked but NOT cleared — hw-1 still draining (holds hardware).
    expect(h.events).toEqual(["shutdown:hw-1", "fork:hw-2"]);
    expect(b.hardwareCleared).toBe(false);

    // hw-1 acks the clean quiesce → main kills it.
    h.reg.onAck(a.id);
    expect(h.events).toContain("kill:hw-1");
    // Still not cleared — process hasn't exited yet.
    expect(h.reg.currentHardware()?.id).toBe("hw-2");

    // hw-1 exits CLEAN (acked) → no janitor → hardware released → b cleared.
    h.reg.onExit(a.id, 0);
    expect(h.events).toContain("down:hw-1:clean");
    expect(h.events).toContain("clear:hw-2");
    expect(h.events).not.toContain("janitor:hw-1");
  });

  it("defers hardware-clear across a janitor sweep on an unclean death", () => {
    const h = harness();
    const a = h.reg.open("manual-control");
    h.reg.claimWindow(a.id, "app-1");
    h.reg.teardown(a.id);
    const b = h.reg.open("manual-control");
    h.events.length = 0;

    // hw-1 dies WITHOUT an ack (timeout kill) → janitor runs → b still deferred.
    h.timers.fire(1); // quiesce deadline → kill hw-1
    expect(h.events).toContain("kill:hw-1");
    h.reg.onExit(a.id, 15);
    expect(h.events).toContain("down:hw-1:killed");
    expect(h.events).toContain("janitor:hw-1");
    expect(h.events).not.toContain("clear:hw-2"); // sweep not done yet
    expect(b.hardwareCleared).toBe(false);

    // Janitor sweep completes → NOW b may acquire.
    h.janitorResolvers[0]();
    return Promise.resolve().then(() => {
      expect(h.events).toContain("clear:hw-2");
    });
  });
});

describe("OrchestratorInstances — teardown transitions", () => {
  it("acks before the deadline: swaps the deadline for the SIGKILL grace, kills, classifies clean", () => {
    const h = harness();
    const a = h.reg.open("manual-control");
    h.reg.teardown(a.id);
    expect(h.timers.pendingCount()).toBe(1);
    h.reg.onAck(a.id);
    expect(h.timers.pendingCount()).toBe(1);
    h.reg.onExit(a.id, 0);
    expect(h.timers.pendingCount()).toBe(0);
    expect(h.events.filter((e) => e.startsWith("down:"))).toEqual(["down:hw-1:clean"]);
  });

  it("times out with no ack: kills + janitors + classifies killed", () => {
    const h = harness();
    const a = h.reg.open("manual-control");
    h.reg.teardown(a.id);
    h.timers.fire(1);
    expect(h.events).toContain("kill:hw-1");
    h.reg.onExit(a.id, null);
    expect(h.events).toContain("down:hw-1:killed");
    expect(h.events).toContain("janitor:hw-1");
  });

  it("an unexpected exit (no teardown) classifies crash + janitors", () => {
    const h = harness();
    const a = h.reg.open("manual-control");
    h.events.length = 0;
    h.reg.onExit(a.id, 6); // native fault, never asked to stop
    expect(h.events).toContain("down:hw-1:crash");
    expect(h.events).toContain("janitor:hw-1");
    expect(h.events).toContain("alive:false");
  });

  it("teardown is idempotent and inert on a dead instance", () => {
    const h = harness();
    const a = h.reg.open("manual-control");
    h.reg.teardown(a.id);
    h.reg.onExit(a.id, 0);
    h.events.length = 0;
    h.reg.teardown(a.id);
    expect(h.events).toEqual([]);
  });
});

describe("OrchestratorInstances — window ownership", () => {
  it("disposes an instance when its last owned window closes", () => {
    const h = harness();
    const a = h.reg.open("manual-control");
    h.reg.claimWindow(a.id, "app-1");
    h.events.length = 0;
    h.reg.onWindowClosed("app-1");
    expect(h.events).toContain("shutdown:hw-1"); // begins drain-and-quiesce
  });

  it("does NOT tear down a just-forked instance that has no window yet", () => {
    const h = harness();
    h.reg.open("manual-control"); // no claimWindow
    h.events.length = 0;
    h.reg.onWindowClosed("app-1"); // unrelated / stale
    expect(h.events).toEqual([]);
  });

  it("maps windows to instances for brokering + crash scoping", () => {
    const h = harness();
    const a = h.reg.open("manual-control");
    h.reg.claimWindow(a.id, "app-1");
    expect(h.reg.instanceForWindow("app-1")?.id).toBe("hw-1");
    expect(h.reg.instanceForWindow("nope")).toBeNull();
  });
});

describe("OrchestratorInstances — profiler per-instance binding", () => {
  it("carries a human session name (the app id) on the instance view", () => {
    const h = harness();
    const a = h.reg.open("manual-control");
    expect(a.sessionName).toBe("manual-control");
  });

  it("attaches an observer window and resolves it via boundInstance (even dead)", () => {
    const h = harness();
    const a = h.reg.open("manual-control");
    h.reg.attachWindow(a.id, "profiler-1");
    expect(h.reg.boundInstance("profiler-1")?.id).toBe("hw-1");
    expect(h.reg.attachmentsOf(a.id)).toEqual(["profiler-1"]);
    // instanceForWindow is OWNED-only: an attachment is not an owned window.
    expect(h.reg.instanceForWindow("profiler-1")).toBeNull();

    // Instance dies — boundInstance STILL resolves it (dead), so the connect
    // broker can fail closed instead of routing to another instance.
    h.reg.onExit(a.id, 6);
    const bound = h.reg.boundInstance("profiler-1");
    expect(bound?.id).toBe("hw-1");
    expect(bound?.phase).toBe("dead");
  });

  it("resolves an OWNED app window via boundInstance too; unknown → null", () => {
    const h = harness();
    const a = h.reg.open("manual-control");
    h.reg.claimWindow(a.id, "app-1");
    expect(h.reg.boundInstance("app-1")?.id).toBe("hw-1");
    expect(h.reg.boundInstance("nope")).toBeNull();
  });

  it("an attached profiler NEVER gates teardown (it may outlive the instance)", () => {
    const h = harness();
    const a = h.reg.open("manual-control");
    h.reg.claimWindow(a.id, "app-1");
    h.reg.attachWindow(a.id, "profiler-1");
    h.events.length = 0;
    // Closing the profiler leaves the app window owning the instance → no drain.
    h.reg.onWindowClosed("profiler-1");
    expect(h.events).toEqual([]);
    expect(h.reg.boundInstance("profiler-1")).toBeNull(); // detached
    // The owned app window still disposes it.
    h.reg.onWindowClosed("app-1");
    expect(h.events).toContain("shutdown:hw-1");
  });
});

describe("OrchestratorInstances — liveness signals", () => {
  it("reports live pids and hardware-alive for the watchdog + probe", () => {
    const h = harness();
    const a = h.reg.open("manual-control");
    expect(h.reg.hardwareAlive()).toBe(true);
    expect(h.reg.livePids().length).toBe(1);
    h.reg.teardown(a.id);
    h.reg.onExit(a.id, 0);
    expect(h.reg.hardwareAlive()).toBe(false);
    expect(h.reg.anyAlive()).toBe(false);
    expect(h.reg.livePids()).toEqual([]);
  });

  it("connectTarget / currentHardware follow the newest live instance", () => {
    const h = harness();
    const a = h.reg.open("manual-control");
    h.reg.teardown(a.id);
    const b = h.reg.open("manual-control");
    expect(h.reg.currentHardware()?.id).toBe(b.id);
    expect(h.reg.connectTarget()).toBe(b.proc);
  });
});

describe("OrchestratorInstances — release guarantees", () => {
  const lastTimer = (h: Harness) => h.timers.pendingIds().at(-1)!;

  it("escalates to SIGKILL when the deadline kill does not end the process", () => {
    const h = harness();
    const a = h.reg.open("manual-control");
    h.reg.teardown(a.id);
    h.timers.fire(lastTimer(h));
    expect(h.events).toContain("kill:hw-1");
    expect(h.events).not.toContain("sigkill:hw-1");
    h.timers.fire(lastTimer(h));
    expect(h.events).toContain("sigkill:hw-1");
  });

  it("escalates to SIGKILL when the process hangs after its ack", () => {
    const h = harness();
    const a = h.reg.open("manual-control");
    h.reg.teardown(a.id);
    h.reg.onAck(a.id);
    expect(h.events).toContain("kill:hw-1");
    h.timers.fire(lastTimer(h));
    expect(h.events).toContain("sigkill:hw-1");
  });

  it("does not SIGKILL a process that exited within the grace", () => {
    const h = harness();
    const a = h.reg.open("manual-control");
    h.reg.teardown(a.id);
    h.reg.onAck(a.id);
    h.reg.onExit(a.id, 0);
    expect(h.timers.pendingCount()).toBe(0);
    expect(h.events).not.toContain("sigkill:hw-1");
  });

  it("allReleased waits for the janitor's success, not just death", () => {
    const h = harness();
    const a = h.reg.open("manual-control");
    h.reg.teardown(a.id);
    h.timers.fire(lastTimer(h));
    h.reg.onExit(a.id, null);
    expect(h.reg.anyAlive()).toBe(false);
    expect(h.reg.allReleased()).toBe(false);
    h.janitorResolvers[0]!(true);
    return Promise.resolve().then(() => {
      expect(h.reg.allReleased()).toBe(true);
    });
  });

  it("a failed janitor never counts as released, but no longer blocks the next app", async () => {
    const h = harness();
    const a = h.reg.open("manual-control");
    h.reg.onExit(a.id, 6);
    const b = h.reg.open("manual-control");
    expect(h.events).not.toContain(`clear:${b.id}`);
    h.janitorResolvers[0]!(false);
    await Promise.resolve();
    expect(h.events).toContain(`clear:${b.id}`);
    h.reg.teardown(b.id);
    h.reg.onAck(b.id);
    h.reg.onExit(b.id, 0);
    expect(h.reg.allReleased()).toBe(false);
  });

  it("a clean ack releases without a janitor", () => {
    const h = harness();
    const a = h.reg.open("manual-control");
    h.reg.teardown(a.id);
    h.reg.onAck(a.id);
    h.reg.onExit(a.id, 0);
    expect(h.reg.allReleased()).toBe(true);
  });

  it("the release deadline covers quiesce, SIGKILL grace and the janitor", () => {
    const h = harness(4000);
    h.clock.now = 1000;
    const a = h.reg.open("manual-control");
    h.reg.teardown(a.id);
    const deadline = h.reg.releaseDeadline();
    expect(deadline).toBeGreaterThan(1000 + 4000 + 1000 + 10_000 - 1);
  });

  it("refuses to open once closed", () => {
    const h = harness();
    h.reg.close();
    expect(() => h.reg.open("manual-control")).toThrow();
    expect(h.events.filter((e) => e.startsWith("fork"))).toEqual([]);
  });

  it("finalizing extends only the reap deadline of a draining instance", () => {
    const h = harness(4000);
    const a = h.reg.open("manual-control");
    h.reg.onFinalizing(a.id);
    expect(h.timers.pendingCount()).toBe(0);
    h.reg.teardown(a.id);
    const before = h.reg.releaseDeadline();
    h.reg.onFinalizing(a.id);
    expect(h.reg.releaseDeadline()).toBeGreaterThan(before);
    expect(h.timers.pendingCount()).toBe(1);
    h.reg.onFinalizing(a.id);
    expect(h.timers.pendingCount()).toBe(1);
    h.timers.fire(lastTimer(h));
    expect(h.events).toContain("kill:hw-1");
  });

  it("finalizing after the ack changes nothing", () => {
    const h = harness();
    const a = h.reg.open("manual-control");
    h.reg.teardown(a.id);
    h.reg.onAck(a.id);
    const before = h.reg.releaseDeadline();
    h.reg.onFinalizing(a.id);
    expect(h.reg.releaseDeadline()).toBe(before);
  });

  it("reports a death to every window brokered to the instance", () => {
    const h = harness();
    const a = h.reg.open("manual-control");
    h.reg.claimWindow(a.id, "app-1");
    expect(h.reg.connectTarget("projection-2")).toBe(a.proc);
    expect(h.reg.boundInstance("projection-2")).toBeNull();
    expect(h.reg.downTargets(a.id).sort()).toEqual(["app-1", "projection-2"]);
    h.reg.onWindowClosed("projection-2");
    expect(h.reg.downTargets(a.id)).toEqual(["app-1"]);
  });

  it("tracks the controller port of instances not yet released", () => {
    const h = harness();
    const a = h.reg.open("manual-control");
    h.reg.setSerialPath(a.id, "/dev/tty.mems");
    expect(h.reg.serialPaths()).toEqual(["/dev/tty.mems"]);
    h.reg.teardown(a.id);
    h.reg.onAck(a.id);
    h.reg.onExit(a.id, 0);
    expect(h.reg.serialPaths()).toEqual([]);
  });
});

describe("OrchestratorInstances — releaseAll on the real clock", () => {
  afterEach(() => vi.useRealTimers());

  function realRegistry(janitor: () => Promise<boolean>) {
    vi.useFakeTimers();
    const events: string[] = [];
    const reg = new OrchestratorInstances({
      fork: () => ({ pid: 1, postMessage: () => {} }),
      sendHardwareClear: () => {},
      sendShutdown: (inst) => events.push(`shutdown:${inst.id}`),
      kill: () => {},
      forceKill: () => {},
      runJanitor: janitor,
      notifyDown: () => {},
      quiesceMs: 100,
    });
    return { reg, events };
  }

  const settle = async (p: Promise<boolean>, ms: number) => {
    let result: boolean | undefined;
    void p.then((r) => (result = r));
    await vi.advanceTimersByTimeAsync(ms);
    return result;
  };

  it("resolves true once every instance acked", async () => {
    const { reg, events } = realRegistry(async () => true);
    const a = reg.open("manual-control");
    const done = reg.releaseAll();
    expect(events).toEqual([`shutdown:${a.id}`]);
    reg.onAck(a.id);
    reg.onExit(a.id, 0);
    expect(await settle(done, 100)).toBe(true);
  });

  it("gives up at once after a failed janitor", async () => {
    const { reg } = realRegistry(async () => false);
    const a = reg.open("manual-control");
    reg.onExit(a.id, 6);
    await vi.advanceTimersByTimeAsync(0);
    expect(await settle(reg.releaseAll(), 0)).toBe(false);
  });

  it("gives up after the deadline when the janitor never settles", async () => {
    const { reg } = realRegistry(() => new Promise<boolean>(() => {}));
    const a = reg.open("manual-control");
    reg.onExit(a.id, 6);
    const done = reg.releaseAll();
    expect(await settle(done, JANITOR_TIMEOUT_MS - 100)).toBeUndefined();
    expect(await settle(done, 200)).toBe(false);
  });
});

describe("OrchestratorInstances — how an opening ended", () => {
  it("answers whoever asks before and after, with the newest", async () => {
    const h = harness();
    const { id } = h.reg.open("manual-control");
    const early = h.reg.opened(id);
    h.reg.onOpening(id, { ready: false, reason: "No cameras" });
    expect(await early).toEqual({ ready: false, reason: "No cameras" });
    h.reg.onOpening(id, { ready: true });
    expect(await h.reg.opened(id)).toEqual({ ready: true });
  });

  it("an app that ends has not opened", async () => {
    const h = harness();
    const { id } = h.reg.open("manual-control");
    const early = h.reg.opened(id);
    h.reg.onExit(id, 6);
    expect(await early).toEqual({ ready: false, reason: "The app ended." });
    expect(await h.reg.opened("hw-99")).toMatchObject({ ready: false });
  });
});
