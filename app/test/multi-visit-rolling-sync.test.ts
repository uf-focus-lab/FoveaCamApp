// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { afterEach, expect, it, vi } from "vitest";
import { effectScope, nextTick, reactive, ref } from "vue";
import { idleRolling, multiFovea, type MultiFoveaResult, type RollingTelemetry } from "@modules/multi-fovea/contract";
import { rigTargets } from "./helpers/rig-targets";
import type { TargetDefinition } from "@modules/multi-fovea/planner/targets";
import { useRollingSync } from "@modules/multi-fovea/rolling-sync";

function status(targets = rigTargets(), revision = 1, phase: RollingTelemetry["phase"] = "running"): RollingTelemetry {
  return { ...idleRolling(), available: true, phase, targets: structuredClone(targets),
    revisions: Object.fromEntries(targets.map(t => [t.id, revision])) };
}

function setup(rolling = status(), ready = true) {
  vi.useFakeTimers();
  const scope = effectScope();
  const telemetry = reactive({ ...multiFovea.telemetry, ready, rolling });
  const targets = ref(rigTargets());
  const requests: Array<{
    name: string; targets: TargetDefinition[]; resolve: (result: MultiFoveaResult) => void;
  }> = [];
  const call = vi.fn((name: string, arg?: { targets: TargetDefinition[] }) => {
    const { promise, resolve } = Promise.withResolvers<MultiFoveaResult>();
    requests.push({ name, targets: arg?.targets ?? [], resolve });
    return promise;
  });
  const sync = scope.run(() => useRollingSync({ telemetry, call }, targets))!;
  return { ...sync, telemetry, targets, requests, unmount: () => scope.stop() };
}
afterEach(() => vi.useRealTimers());

it("starts on readiness once and sends edits made while arming after running telemetry arrives", async () => {
  const { telemetry, targets, requests } = setup(idleRolling(), false);
  telemetry.rolling.available = true;
  await nextTick();
  expect(requests).toHaveLength(0);
  telemetry.ready = true;
  await nextTick();
  expect(requests[0]).toMatchObject({ name: "startRolling", targets: rigTargets() });
  telemetry.rolling = status(rigTargets(), 1, "starting");
  targets.value[0].eyes = "L";
  await nextTick();
  targets.value[0].label = "Corner";
  requests[0].resolve({ ok: true });
  await nextTick();
  expect(requests).toHaveLength(1);
  expect(requests[0].targets[0].eyes).toBe("stereo");
  telemetry.rolling = status();
  await nextTick();
  expect(requests).toHaveLength(2);
  expect(requests[1].name).toBe("updateRolling");
  expect(requests[1].targets[0]).toMatchObject({ eyes: "L", label: "Corner" });
});

it("adopts an existing or externally changed roster, including an empty one, without echoing it", async () => {
  const external = rigTargets(8000).reverse();
  const { telemetry, targets, requests } = setup(status(external));
  await nextTick();
  expect(targets.value).toEqual(external);
  const stable = targets.value[0];
  telemetry.rolling = { ...status(external), visits: 77 };
  await nextTick();
  expect(targets.value[0]).toBe(stable);
  telemetry.rolling = status([]);
  await nextTick();
  expect(targets.value).toEqual([]);
  expect(requests).toHaveLength(0);
  targets.value.push(rigTargets()[0]);
  await nextTick();
  expect(requests[0].name).toBe("updateRolling");
});

it("coalesces nested edits and reorders without overwriting them with delayed echoes", async () => {
  const { targets, telemetry, requests, pending } = setup();
  const [object, ring] = targets.value;
  if (object.program.kind !== "object" || ring.program.kind !== "ring") throw new Error("Wrong fixture");
  object.program.exposureUs = 2100;
  await nextTick();
  for (let i = 1; i <= 15; i++) {
    ring.program.profile.scan_window[0] = i / 100;
    await nextTick();
  }
  targets.value.splice(1, 1);
  targets.value.unshift(ring);
  await vi.advanceTimersByTimeAsync(100);
  expect(requests).toHaveLength(1);
  requests[0].resolve({ ok: true });
  await nextTick();
  expect(requests).toHaveLength(2);
  expect(requests[1].targets[0]).toMatchObject({ id: ring.id, program: { profile: { scan_window: [0.15, 1] } } });
  requests[1].resolve({ ok: true });
  await nextTick();
  expect(pending(object)).toBe(true);
  telemetry.rolling = status(requests[0].targets, 2);
  await nextTick();
  expect(targets.value[0]).toBe(ring);
  expect(pending(ring)).toBe(true);
  expect(pending(object)).toBe(false);
  telemetry.rolling = status(requests[1].targets, 3);
  await nextTick();
  expect(pending(ring)).toBe(false);
  telemetry.rolling = status(requests[0].targets, 2);
  await nextTick();
  expect(targets.value[0]).toBe(ring);
  expect(requests).toHaveLength(2);
});

it("sends a drag immediately and always flushes the latest position, even a return to the original", async () => {
  const { targets, requests, pending, telemetry } = setup();
  const object = targets.value[0];
  if (object.location.kind !== "fixed") throw new Error("Wrong fixture");
  const { angle } = object.location;
  const initial = angle.x;
  angle.x = 0.001;
  await nextTick();
  requests[0].resolve({ ok: true });
  for (let i = 2; i <= 20; i++) {
    angle.x = i / 1000;
    await nextTick();
  }
  angle.x = initial;
  await nextTick();
  expect(pending(object)).toBe(true);
  expect(requests).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(40);
  expect(requests[1].targets).toEqual(rigTargets());
  requests[1].resolve({ ok: true });
  await nextTick();
  expect(pending(object)).toBe(true);
  telemetry.rolling = status(requests[0].targets, 2);
  await nextTick();
  expect(targets.value[0]).toBe(object);
  telemetry.rolling = status(requests[1].targets, 3);
  await nextTick();
  expect(pending(object)).toBe(false);
  expect(requests).toHaveLength(2);
});

it("names a rejection that comes without a reason", async () => {
  const { targets, requests, telemetry, error } = setup();
  targets.value[0].label = "Invalid";
  await nextTick();
  requests[0].resolve({ ok: false, reason: "" } as never);
  await vi.advanceTimersByTimeAsync(80);
  telemetry.rolling = status();
  await nextTick();
  expect(error.value).toBe("Not applied");
});

it("shows a rejection without spinning, allows revert, and preserves a newer valid edit", async () => {
  const { targets, requests, telemetry, error, revert } = setup();
  const rejection = { ok: false, reason: "Outside live limits" } as const;
  targets.value[0].label = "Invalid";
  await nextTick();
  requests[0].resolve(rejection);
  await vi.advanceTimersByTimeAsync(80);
  telemetry.rolling = status();
  await nextTick();
  expect(error.value).toBe(rejection.reason);
  expect(targets.value[0].label).toBe("Invalid");
  revert();
  await nextTick();
  expect(targets.value).toEqual(rigTargets());
  expect(requests).toHaveLength(1);
  targets.value[0].label = "Invalid";
  await nextTick();
  targets.value[0].label = "Fixed";
  await nextTick();
  requests[1].resolve(rejection);
  await vi.advanceTimersByTimeAsync(40);
  expect(requests[2].targets[0].label).toBe("Fixed");
  expect(error.value).toBe("");
});

it("retries a rejected start only on request, respects a stop, and starts when the cameras reconnect", async () => {
  const { requests, telemetry, retry, error } = setup(status([], 1, "idle"));
  requests[0].resolve({ ok: false, reason: "Controller disconnected" });
  await nextTick();
  telemetry.rolling = status([], 1, "idle");
  await nextTick();
  expect(requests).toHaveLength(1);
  expect(error.value).toBe("Controller disconnected");
  retry();
  telemetry.rolling = status();
  requests[1].resolve({ ok: true });
  await nextTick();
  telemetry.rolling = status(rigTargets(), 1, "idle");
  await nextTick();
  expect(requests).toHaveLength(2);
  telemetry.ready = false;
  await nextTick();
  telemetry.ready = true;
  await nextTick();
  expect(requests[2].name).toBe("startRolling");
});

it("sends disabled and empty rosters, and nothing more after unmount", async () => {
  const { requests, targets, unmount } = setup();
  targets.value.forEach(t => { t.enabled = false; });
  await nextTick();
  expect(requests[0].targets.every(t => !t.enabled)).toBe(true);
  targets.value.splice(0);
  requests[0].resolve({ ok: true });
  await vi.advanceTimersByTimeAsync(40);
  expect(requests[1]).toMatchObject({ name: "updateRolling", targets: [] });
  targets.value.push(rigTargets()[0]);
  await nextTick();
  unmount();
  expect(requests[2]).toMatchObject({ name: "updateRolling", targets: rigTargets().slice(0, 1) });
  requests[1].resolve({ ok: true });
  await vi.advanceTimersByTimeAsync(100);
  expect(requests).toHaveLength(3);
});

it("does not re-arm when an external stop overtakes a queued update", async () => {
  const { requests, telemetry, targets } = setup();
  targets.value[0].label = "First";
  await nextTick();
  targets.value[0].label = "Last";
  await nextTick();
  telemetry.rolling = status(requests[0].targets, 2, "idle");
  await nextTick();
  requests[0].resolve({ ok: true });
  await vi.advanceTimersByTimeAsync(80);
  expect(requests).toHaveLength(1);
  targets.value[0].label = "New edit";
  await nextTick();
  expect(requests[1].name).toBe("startRolling");
});

it("holds the tour after a user stop until Play, even through edits and reconnects", async () => {
  const { requests, telemetry, targets, stop, play, held } = setup();
  const stopping = stop();
  expect(held.value).toBe(true);
  expect(requests[0].name).toBe("stopRolling");
  requests[0].resolve({ ok: true });
  await stopping;
  telemetry.rolling = status(rigTargets(), 1, "idle");
  await nextTick();
  targets.value[0].label = "Edited while stopped";
  await nextTick();
  telemetry.ready = false;
  await nextTick();
  telemetry.ready = true;
  await nextTick();
  expect(requests).toHaveLength(1);
  play();
  expect(held.value).toBe(false);
  expect(requests[1]).toMatchObject({ name: "startRolling" });
  expect(requests[1].targets[0].label).toBe("Edited while stopped");
});

it("adopts a server-resolved auto eye and acknowledges the normalized roster without echoing an edit", async () => {
  const { telemetry, targets, requests, pending } = setup();
  Object.assign(targets.value[0], { eyes: "L", autoEye: true });
  await nextTick();
  expect(requests).toHaveLength(1);
  requests[0].resolve({ ok: true, monoAssignments: { [targets.value[0].id]: "R" } });
  await nextTick();
  await nextTick();
  expect(targets.value[0].eyes).toBe("R");
  expect(pending(targets.value[0])).toBe(true);
  telemetry.rolling = status(requests[0].targets.map(target => target.id === targets.value[0].id
    ? { ...target, eyes: "R" } : target), 2);
  await nextTick();
  expect(pending(targets.value[0])).toBe(false);
  expect(requests).toHaveLength(1);
});

it("sends the last edit as the window closes, once, and never starts a tour by closing", async () => {
  const { targets, requests, telemetry, unmount } = setup();
  targets.value[0].label = "First";
  await nextTick();
  targets.value[0].label = "Second";
  await nextTick();
  targets.value[0].label = "Last";
  unmount();
  expect(requests.map(r => [r.name, r.targets[0].label])).toEqual([["updateRolling", "First"], ["updateRolling", "Last"]]);
  requests.forEach(r => r.resolve({ ok: true }));
  await vi.runAllTimersAsync();
  expect(requests).toHaveLength(2);
  expect(telemetry.rolling.phase).toBe("running");

  const idle = setup(status(rigTargets(), 1, "idle"));
  const before = idle.requests.length;
  idle.targets.value[0].label = "Edited";
  idle.unmount();
  expect(idle.requests).toHaveLength(before);

  const settled = setup();
  settled.unmount();
  expect(settled.requests).toHaveLength(0);
});

it.each(["halted", "waiting"])("starts nothing by an edit while the tour is %s, until Start is pressed", async (fault) => {
  const { telemetry, targets, requests, play } = setup();
  await nextTick();
  telemetry.rolling = { ...status(rigTargets(), 1, "idle"), fault };
  await nextTick();
  targets.value[0].label = "Moved";
  await nextTick();
  expect(requests).toHaveLength(0);
  play();
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({ name: "startRolling", targets: [{ label: "Moved" }, {}, {}] });
  requests[0].resolve({ ok: false, reason: "The mirror output is switched off." });
  await nextTick();
  targets.value[0].label = "Again";
  await nextTick();
  expect(requests).toHaveLength(1);
});
