// The renderer error tray + the `useSession().call()` default
// rejection surface.
//
// `client.ts` runs DOM-only code at import (it registers a `window.foveaBridge`
// down-report hook and a keydown listener at module scope), so a minimal
// `window` is stubbed BEFORE the dynamic import. `connect()` is then driven
// through a fake MessagePort pair (the DOM `onmessage`/`postMessage` shape a
// real `Channel` wraps) so a rejecting command round-trips end to end.

import { beforeAll, afterEach, describe, expect, it } from "vitest";
import {
  Channel,
  cmd,
  defineContract,
  topic,
  type Endpoint,
} from "@lib/orchestrator/protocol";

// --- minimal DOM window (must exist before client.ts is imported) -----------
const listeners: Record<string, Array<(e: unknown) => void>> = {};
const win = {
  addEventListener: (t: string, f: (e: unknown) => void) => (listeners[t] ??= []).push(f),
  removeEventListener: (t: string, f: (e: unknown) => void) => {
    const a = listeners[t];
    if (a) a.splice(a.indexOf(f), 1);
  },
  dispatch: (t: string, e: unknown) => (listeners[t] ?? []).slice().forEach((f) => f(e)),
  postMessage: () => {},
  foveaBridge: {
    onOrchestratorDown: () => {},
    connectOrchestrator: () => {},
    writePerfSnapshot: async () => "",
    openProfilerWindow: () => {},
    onHardwareAlarm: () => () => {},
    getHardwareAlarm: async () => null,
  },
};
(globalThis as unknown as { window: typeof win }).window = win;

// A fake DOM `MessagePort` pair — `onmessage`/`postMessage(data, transfer?)`,
// async delivery like the real thing.
type DomPort = {
  onmessage: ((e: { data: unknown }) => void) | null;
  postMessage(data: unknown, transfer?: unknown[]): void;
  start(): void;
  close(): void;
};
function domPortPair(): [DomPort, DomPort] {
  const a: DomPort = { onmessage: null, postMessage: () => {}, start() {}, close() {} };
  const b: DomPort = { onmessage: null, postMessage: () => {}, start() {}, close() {} };
  a.postMessage = (d) => queueMicrotask(() => b.onmessage?.({ data: d }));
  b.postMessage = (d) => queueMicrotask(() => a.onmessage?.({ data: d }));
  return [a, b];
}

let client: typeof import("@lib/orchestrator/client");
beforeAll(async () => {
  client = await import("@lib/orchestrator/client");
});
afterEach(() => client.clearErrors());

describe("error tray ring (value-sweep)", () => {
  it("coalesces a repeated scope+message into a front-of-ring count bump", () => {
    client.reportToTray("cam", "boom");
    client.reportToTray("cam", "boom");
    client.reportToTray("rec", "other");
    expect(client.errorTray).toHaveLength(2);
    const boom = client.errorTray.find((r) => r.scope === "cam")!;
    expect(boom.count).toBe(2);
    // A later repeat bumps the count AND moves it back to the front.
    client.reportToTray("cam", "boom");
    expect(client.errorTray[0].scope).toBe("cam");
    expect(client.errorTray[0].count).toBe(3);
  });

  it("dismisses one report and clears the rest", () => {
    client.reportToTray("a", "1");
    client.reportToTray("b", "2");
    client.dismissError(client.errorTray[0]);
    expect(client.errorTray).toHaveLength(1);
    client.clearErrors();
    expect(client.errorTray).toHaveLength(0);
  });

  it("bounds the ring and keeps newest-first order", () => {
    for (let i = 0; i < 60; i++) client.reportToTray("s", `m${i}`);
    expect(client.errorTray.length).toBeLessThanOrEqual(50);
    expect(client.errorTray[0].message).toBe("m59");
  });

  it("defaults to level error and never coalesces across levels", () => {
    client.reportToTray("cam", "boom");
    expect(client.errorTray[0].level).toBe("error");
    client.reportToTray("trigger-sync", "waiting", "warning");
    expect(client.errorTray[0].level).toBe("warning");
    // Same scope+message at the other level is a DISTINCT row, not a bump.
    client.reportToTray("trigger-sync", "waiting", "error");
    expect(client.errorTray).toHaveLength(3);
    expect(client.errorTray[0].level).toBe("error");
    // A repeat at the matching level coalesces as before.
    client.reportToTray("trigger-sync", "waiting", "warning");
    const warn = client.errorTray.find((r) => r.level === "warning")!;
    expect(warn.count).toBe(2);
  });

  it("coalesces warnings by SCOPE — a flapping reason updates one row in place", () => {
    // The failing-rig scenario: serialized engage retries with a varying
    // message ("engage failed: CMD timeout after N ms") must never fill the
    // ring — warnings are STATE, one row per scope tracking the latest.
    client.reportToTray("trigger-sync", "engage failed: CMD timeout after 3012 ms", "warning");
    client.reportToTray("trigger-sync", "engage failed: CMD timeout after 2987 ms", "warning");
    client.reportToTray("trigger-sync", "no controller connected", "warning");
    expect(client.errorTray).toHaveLength(1);
    expect(client.errorTray[0].message).toBe("no controller connected");
    expect(client.errorTray[0].count).toBe(3);
    // ERRORS on the same scope stay exact-match events — distinct messages
    // are distinct rows.
    client.reportToTray("trigger-sync", "boom A");
    client.reportToTray("trigger-sync", "boom B");
    expect(client.errorTray).toHaveLength(3);
  });
});

describe("header alert", () => {
  it("shows the fault glyph once an error is held, the warning glyph otherwise", async () => {
    const { createSSRApp } = await import("vue");
    const { renderToString } = await import("vue/server-renderer");
    const { codiconPaths } = await import("@src/ui/codicon-paths");
    const { default: ErrorTray } = await import("@src/components/ErrorTray.vue");
    const glyph = async () => {
      const html = await renderToString(createSSRApp(ErrorTray));
      return (["error", "warning"] as const).filter(name => html.includes(codiconPaths[name]!));
    };
    expect(await glyph()).toEqual(["warning"]);
    client.reportToTray("trigger-sync", "waiting", "warning");
    expect(await glyph()).toEqual(["warning"]);
    client.reportToTray("cam", "boom");
    expect(await glyph()).toEqual(["error"]);
  });
});

describe("useSession().call() default rejection surface (value-sweep)", () => {
  it("surfaces a command rejection to the tray AND still rejects for an explicit catch", async () => {
    const contract = defineContract({
      state: {},
      telemetry: {},
      frames: [] as const,
      commands: { boom: cmd<void, void>() },
    });
    const session = client.useSession(contract, "sess");

    // Feed a fake orchestrator port so `connect()` (hence `call`'s `ready`)
    // resolves, with a server Channel that rejects the `boom` command.
    const [clientPort, serverPort] = domPortPair();
    const serverEp: Endpoint = {
      post: (d) => serverPort.postMessage(d),
      onMessage: (cb) => {
        serverPort.onmessage = (e) => cb(e.data);
      },
      close: () => serverPort.close(),
    };
    const server = new Channel(serverEp);
    server.handle(topic.command("sess", "boom"), () => {
      throw new Error("kaboom");
    });
    win.dispatch("message", { data: "orchestrator:port", ports: [clientPort] });

    // The explicit `.catch` still runs (double-surface: control flow preserved).
    let caught: unknown;
    await session.call("boom", undefined).catch((e) => (caught = e));
    expect((caught as Error).message).toMatch(/kaboom/);

    // ...and the rejection ALSO landed in the tray at the one chokepoint.
    expect(client.errorTray).toHaveLength(1);
    expect(client.errorTray[0].scope).toBe("sess");
    expect(client.errorTray[0].message).toMatch(/boom:.*kaboom/);

    // An outcome the call site expects rejects without an entry.
    client.clearErrors();
    server.handle(topic.command("sess", "boom"), () => { throw Object.assign(new Error("Stopped."), { code: "stopped" }); });
    await expect(session.call("boom", undefined, { expected: ["stopped"] })).rejects.toMatchObject({ code: "stopped" });
    expect(client.errorTray).toHaveLength(0);
    await expect(session.call("boom", undefined)).rejects.toThrow("Stopped.");
    expect(client.errorTray).toHaveLength(1);
  });
});
