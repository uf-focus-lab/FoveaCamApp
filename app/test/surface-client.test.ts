// The page's side of a surface worker that fails, over a fake port.
// spec: docs/spec/orchestration/frame-surface.md#failures
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { FromSurface, ToSurface } from "@lib/surface/protocol";

type Port = { sent: ToSurface[]; onmessage?: (event: { data: FromSurface }) => void };
/** The worker's ends, one per connection. */
let ports: Port[];
let page: (event: { source: unknown; data: unknown }) => void;
beforeEach(() => {
  vi.useFakeTimers();
  vi.resetModules();
  ports = [];
  vi.stubGlobal("MessageChannel", class {
    port1 = { sent: [] as unknown[], postMessage: (message: unknown) => void this.port1.sent.push(message), close() {}, start() {} };
    port2 = { peer: this.port1 };
  });
  vi.stubGlobal("window", {
    addEventListener: (_: string, run: typeof page) => (page = run),
    postMessage: (_: string, __: string, [port]: { peer: Port }[]) => void ports.push(port!.peer),
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function setup() {
  const { surface, openHelper } = await import("@lib/surface/client");
  const reports: string[] = [];
  surface.onTrouble((message) => reports.push(message));
  const say = (data: FromSurface) => ports.at(-1)!.onmessage!({ data });
  const ring = { shmName: "/a", bytes: 4, format: "gray8" as const, width: 2, height: 2 };
  const events = { frame: vi.fn(), closed: vi.fn(), failing: vi.fn() };
  return { surface, reports, say, ring, events, openHelper };
}
const meters = { t: "stats", sources: { 1: { idleMs: 10, frames: 3 } } } as unknown as FromSurface;

it("starts over once with the rings that were open, then stays faulted by name", async () => {
  const s = await setup();
  const { source } = s.surface.openRing(s.ring, s.events);
  const helper = s.openHelper("led-detector");
  helper.onerror = vi.fn();
  const pictured = s.surface.snapshot([source]);
  s.say(meters);
  s.say({ t: "down", message: "boom" });
  expect(ports).toHaveLength(2);
  expect(ports[1]!.sent).toEqual([{ t: "ring", source, ring: s.ring }]);
  expect(s.surface.generation.value).toBe(1);
  expect(s.surface.fault.value).toBeNull();
  expect(s.surface.stats.value).toEqual({});
  expect(helper.onerror).toHaveBeenCalledOnce();
  await expect(pictured).resolves.toEqual([]);

  page({ source: globalThis.window, data: { t: "fovea:surface-down", message: "did not load" } });
  expect(s.surface.fault.value).toBe("did not load");
  expect(ports).toHaveLength(2);
  s.surface.openRing(s.ring, s.events);
  expect(ports).toHaveLength(2);
  expect(s.reports).toEqual(["Pictures were restarted: boom.", "Pictures stopped: did not load. Reopen the window."]);
});

it("lets the meters grow old on the page's clock, and gives a silent worker up", async () => {
  const s = await setup();
  s.surface.openRing(s.ring, s.events);
  s.say(meters);
  vi.advanceTimersByTime(3000);
  expect(s.surface.statsAge.value).toBeGreaterThan(2000);
  s.say(meters);
  expect(s.surface.statsAge.value).toBe(0);
  vi.advanceTimersByTime(6000);
  expect(s.reports).toEqual(["Pictures were restarted: the surface worker does not answer."]);
  vi.advanceTimersByTime(6000);
  expect(s.surface.fault.value).toBe("the surface worker does not answer");
});

it("reports a missing GPU as the reason nothing is drawn, until it is back", async () => {
  const s = await setup();
  s.surface.start();
  s.say({ t: "gpu", error: "WebGL2 is not available" });
  expect(s.surface.fault.value).toBe("WebGL2 is not available");
  s.say({ t: "gpu", error: null });
  expect(s.surface.fault.value).toBeNull();
});
