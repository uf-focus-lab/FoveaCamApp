// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// Every way an instance ends has a name, in its own log and in MAIN's history.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InstanceToMain, TeardownEvent } from "@lib/orchestrator/instance-messages";
import { createTeardown, DRAIN_MS, FINALIZE_DRAIN_MS, RELEASE_MS, type TeardownDeps } from "@orchestrator/teardown";
import { InstanceExitHistory } from "../electron/instance-exits";

const never = () => new Promise<never>(() => {});
const session = (name: string, over: Partial<{ busy: string; drained: () => Promise<unknown> }> = {}) => ({
  name,
  busyReason: () => over.busy ?? null,
  releaseResources: vi.fn(),
  drained: over.drained ?? (() => Promise.resolve()),
});

let dir: string;
beforeEach(() => {
  vi.useFakeTimers();
  dir = mkdtempSync(path.join(tmpdir(), "fovea-exits-"));
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

function harness(over: Partial<TeardownDeps> = {}) {
  const posted: InstanceToMain[] = [];
  const lines: string[] = [];
  const order: string[] = [];
  const die = vi.fn();
  const push = (line: string) => void lines.push(line);
  const deps: TeardownDeps = {
    disarm: async () => (order.push("disarm"), true),
    sessions: () => [session("a")],
    afterDrain: () => void order.push("after-drain"),
    camerasGranted: () => true,
    closeCameras: async () => void order.push("close-cameras"),
    post: (message) => void posted.push(message),
    die,
    log: { log: push, error: push },
    now: Date.now,
    ...over,
  };
  const teardown = createTeardown(deps);
  const history = new InstanceExitHistory(path.join(dir, "exits.json"), Date.now, { log: push, warn: push });
  /** What MAIN makes of the messages when the process then ends. */
  const end = (facts: { reaped?: boolean; code?: number | null } = {}) => {
    history.requested("hw-1");
    for (const message of posted) if (message.type === "teardown") history.report("hw-1", message.event);
    history.ended("hw-1", "test", { acked: posted.some((m) => m.type === "quiesced"), reaped: false, code: 0, ...facts });
    return history.snapshot();
  };
  return { teardown, posted, lines, order, die, end };
}
const outcomes = (posted: InstanceToMain[]) => posted.flatMap((m) =>
  m.type === "teardown" && m.event.at === "done" ? [`${m.event.step} ${m.event.outcome}`] : []);

describe("an instance teardown", () => {
  it("disarms, drains, releases, then acks", async () => {
    const h = harness();
    await h.teardown.run("requested");
    expect(h.order).toEqual(["disarm", "after-drain", "close-cameras"]);
    expect(outcomes(h.posted)).toEqual(["mirrors disarmed", "sessions drained", "cameras released"]);
    expect(h.posted.at(-1)).toEqual({ type: "quiesced" });
    expect(h.die).not.toHaveBeenCalled();
    expect(h.lines.at(-1)).toMatch(/^\[teardown\] acked after \d+ ms$/);
    expect(h.end()).toMatchObject({ acked: 1, unacked: 0, outcomes: { acked: 1 }, recent: [{ outcome: "acked", app: "test" }] });
    expect(h.lines.at(-1)).toMatch(/hw-1 \(test\): acked after \d+ ms, code 0; mirrors disarmed/);
  });

  it("runs once, whatever asks again", async () => {
    const h = harness();
    const first = h.teardown.run("requested");
    await h.teardown.run("uncaught");
    await first;
    expect(h.order.filter((step) => step === "disarm")).toHaveLength(1);
    expect(h.die).not.toHaveBeenCalled();
  });

  it("still acks after a session drain timed out, and names the session", async () => {
    const h = harness({ sessions: () => [session("a"), session("slow", { drained: never })] });
    const run = h.teardown.run("requested");
    await vi.advanceTimersByTimeAsync(DRAIN_MS);
    await run;
    expect(h.lines).toContain(`[teardown] sessions timed-out (after ${DRAIN_MS} ms, waiting for slow) ${DRAIN_MS} ms`);
    expect(h.lines.at(-1)).toContain("acked after");
    expect(h.end().recent[0]).toMatchObject({ outcome: "acked", steps: [{}, { outcome: "timed-out", detail: expect.stringContaining("slow") }, {}] });
  });

  it("gives a finalizing recording the longer drain, once the mirrors are safe", async () => {
    const sessions = () => [session("rec", { busy: "recording", drained: never })];
    const safe = harness({ sessions });
    const run = safe.teardown.run("requested");
    await vi.advanceTimersByTimeAsync(DRAIN_MS);
    expect(safe.posted).toContainEqual({ type: "finalizing" });
    expect(outcomes(safe.posted)).toEqual(["mirrors disarmed"]);
    await vi.advanceTimersByTimeAsync(FINALIZE_DRAIN_MS);
    await run;

    const unsafe = harness({ sessions, disarm: async () => false });
    void unsafe.teardown.run("requested");
    await vi.advanceTimersByTimeAsync(DRAIN_MS);
    expect(unsafe.posted).not.toContainEqual({ type: "finalizing" });
    expect(outcomes(unsafe.posted)).toContain("sessions timed-out");
  });

  it.each([
    ["mirrors-not-disarmed", { disarm: async () => false }, "mirrors not-disarmed"],
    ["mirrors-not-disarmed", { disarm: () => Promise.reject(new Error("port gone")) }, "mirrors failed (Error: port gone)"],
    ["cameras-not-released", { closeCameras: never }, `cameras timed-out (after ${RELEASE_MS} ms)`],
    ["cameras-not-released", { closeCameras: () => Promise.reject(new Error("busy")) }, "cameras failed (Error: busy)"],
  ] as const)("does not ack: %s", async (outcome, over, line) => {
    const h = harness(over as Partial<TeardownDeps>);
    const run = h.teardown.run("requested");
    await vi.advanceTimersByTimeAsync(RELEASE_MS);
    await run;
    expect(h.posted).not.toContainEqual({ type: "quiesced" });
    expect(h.die).toHaveBeenCalledOnce();
    expect(h.lines.at(-1)).toMatch(/^\[teardown\] not acked after/);
    expect(h.lines.at(-1)).toContain(line);
    expect(h.end({ code: null })).toMatchObject({ acked: 0, unacked: 1, outcomes: { [outcome]: 1 } });
  });

  it.each(["uncaught", "terminated"] as const)("never acks a cold exit (%s)", async (cause) => {
    const h = harness({ camerasGranted: () => false });
    await h.teardown.run(cause);
    expect(outcomes(h.posted)).toContain("cameras never-held");
    expect(h.posted).not.toContainEqual({ type: "quiesced" });
    expect(h.die).toHaveBeenCalledOnce();
    expect(h.lines.at(-1)).toContain(`cold exit (${cause})`);
    expect(h.end().recent[0]).toMatchObject({ outcome: "cold-exit", cause });
  });

  it("names the step MAIN's deadline ended", async () => {
    const h = harness({ disarm: never });
    void h.teardown.run("requested");
    await vi.advanceTimersByTimeAsync(6000);
    h.teardown.reaped();
    expect(h.lines).toEqual(["[teardown] not acked: terminated during mirrors"]);
    expect(h.end({ reaped: true }).recent[0]).toMatchObject({ outcome: "reap-deadline", during: "mirrors" });
  });

  it("goes on when MAIN is gone", async () => {
    const h = harness({ post: () => { throw new Error("closed"); } });
    await h.teardown.run("requested");
    expect(h.order).toContain("close-cameras");
  });
});

describe("MAIN's exit history", () => {
  const quiet = { log: () => {}, warn: () => {} };
  const step = (event: TeardownEvent) => event;

  it("adds to the launches before it and keeps the newest exits", () => {
    const file = path.join(dir, "logs", "exits.json");
    for (let launch = 0; launch < 2; launch++) {
      const history = new InstanceExitHistory(file, Date.now, quiet);
      for (let i = 0; i < 40; i++) history.ended(`hw-${launch}-${i}`, "app", { acked: i > 0, reaped: false, code: 0 });
    }
    const exits = new InstanceExitHistory(file, Date.now, quiet).snapshot();
    expect(exits).toMatchObject({ acked: 78, unacked: 2, outcomes: { acked: 78, died: 2 } });
    expect(exits.recent).toHaveLength(50);
    expect(exits.recent.at(-1)!.instance).toBe("hw-1-39");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(exits);
  });

  it("starts over on an unreadable file", () => {
    const file = path.join(dir, "exits.json");
    writeFileSync(file, "{");
    expect(new InstanceExitHistory(file, Date.now, quiet).snapshot()).toMatchObject({ acked: 0, unacked: 0 });
  });

  it("tells a process that died from one that died tearing down", () => {
    const history = new InstanceExitHistory(path.join(dir, "exits.json"), Date.now, quiet);
    history.ended("live", "app", { acked: false, reaped: false, code: 11 });
    history.report("draining", step({ at: "begin", cause: "requested" }));
    history.report("draining", step({ at: "step", step: "sessions" }));
    history.ended("draining", "app", { acked: false, reaped: false, code: 11 });
    history.requested("deaf");
    history.ended("deaf", "app", { acked: false, reaped: true, code: null });
    expect(history.snapshot().recent.map(({ outcome, during }) => [outcome, during])).toEqual([
      ["died", undefined], ["died-in-teardown", "sessions"], ["reap-deadline", undefined],
    ]);
  });
});
