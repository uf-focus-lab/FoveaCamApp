// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// The one path of every connector call: what refuses it, what ends it, and when its command is free again.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectorDispatcher, MAX_OPEN_CALLS, type ProviderRoute } from "@lib/connector/dispatcher";
import { OperationLog } from "@lib/connector/log";
import type { ConnectorCommand, InvokeOptions } from "@lib/connector/types";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

type Started = { command: string; args: unknown; options: InvokeOptions; resolve(value?: unknown): void; reject(error: unknown): void };

/** A provider that records its calls and answers only when told. */
function route(goneCode: ProviderRoute["goneCode"] = "peer_gone") {
  const calls: Started[] = [];
  return {
    goneCode, calls,
    call: (command: string, args: unknown, options: InvokeOptions) =>
      new Promise((resolve, reject) => { calls.push({ command, args, options, resolve, reject }); }),
  };
}
const COMMANDS: ConnectorCommand[] = [
  { name: "show", unavailable: null, args: { type: "object", properties: { seed: { type: "number" } }, required: ["seed"], additionalProperties: false } },
  { name: "off", unavailable: "The strip is cooling." },
  { name: "hold", unavailable: null, open: true },
];
function setup() {
  const log = new OperationLog(), listed = vi.fn(), returned = vi.fn();
  const dispatcher = new ConnectorDispatcher(log, listed, returned), strip = route();
  dispatcher.register("strip", strip, COMMANDS);
  const show = (options?: InvokeOptions) => {
    const call = dispatcher.request("agent", "strip.show", { seed: 1 }, options);
    call.done.catch(() => {});
    return call;
  };
  return { log, listed, returned, dispatcher, strip, show, entry: () => log.all().at(-1)! };
}

describe("a call", () => {
  it("is refused before its provider hears of it", async () => {
    const { dispatcher, strip, entry } = setup();
    for (const [command, args, options, code] of [
      ["strip.gone", null, {}, "unknown_command"], ["table.show", null, {}, "unknown_command"], ["show", null, {}, "unknown_command"],
      ["strip.off", null, {}, "unavailable"], ["strip.show", {}, {}, "invalid_args"], ["strip.show", { seed: 1, speed: 2 }, {}, "invalid_args"],
      ["strip.show", { seed: 1 }, { ackMs: 0 }, "invalid_args"], ["strip.show", { seed: 1 }, { ackMs: Infinity }, "invalid_args"],
      ["strip.show", { seed: 1 }, { doneMs: -1 }, "invalid_args"], ["strip.show", { seed: 1 }, { doneMs: NaN }, "invalid_args"],
    ] as const) {
      const onAck = vi.fn();
      await expect(dispatcher.invoke("agent", command, args, { ...options, onAck }), `${command} ${code}`).rejects.toMatchObject({ code });
      expect(onAck).not.toHaveBeenCalled();
      expect(entry()).toMatchObject({ command, status: "error", error: { code } });
    }
    expect(strip.calls).toEqual([]);
    await expect(dispatcher.invoke("agent", "strip.off", null)).rejects.toThrow("The strip is cooling.");
  });

  it("is acknowledged by its provider alone, then done; its progress counts until then", async () => {
    const { strip, show, entry } = setup(), onProgress = vi.fn();
    const call = show({ onProgress }), { options, resolve, args } = strip.calls[0]!;
    expect([args, options.by]).toEqual([{ seed: 1 }, { kind: "peer", name: "agent" }]);
    await vi.advanceTimersByTimeAsync(10);
    expect(entry().status).toBe("sent");
    options.onAck!();
    await call.acked;
    expect(entry()).toMatchObject({ status: "acked", ackedAfterMs: 10 });
    options.onProgress!("half");
    expect(onProgress).toHaveBeenCalledWith("half");
    resolve("shown");
    expect(await call.done).toBe("shown");
    expect(entry()).toMatchObject({ status: "done", result: "shown" });
  });

  it("passes on its provider's own error", async () => {
    const { strip, show, entry } = setup(), call = show();
    strip.calls[0]!.reject(Object.assign(new Error("The strip has no power."), { code: "no_power" }));
    await expect(call.done).rejects.toThrow("no power");
    expect(entry().status).toBe("error");
  });

  it("ends with no_ack when nobody acknowledges, and with timeout when it is not done after that", async () => {
    const { strip, show } = setup();
    const silent = show({ ackMs: 300, doneMs: 50 });
    await vi.advanceTimersByTimeAsync(299);
    expect(strip.calls[0]!.options.signal!.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(silent.acked).rejects.toMatchObject({ code: "no_ack", message: "No acknowledgement within 300 ms." });
    expect(strip.calls[0]!.options.signal!.aborted).toBe(true);
    strip.calls[0]!.resolve();
    await vi.advanceTimersByTimeAsync(0);

    const slow = show({ ackMs: 300, doneMs: 50 });
    await vi.advanceTimersByTimeAsync(299);
    strip.calls[1]!.options.onAck!();
    await slow.acked;
    await vi.advanceTimersByTimeAsync(49);
    expect(strip.calls[1]!.options.signal!.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(slow.done).rejects.toMatchObject({ code: "timeout" });
  });

  it("has no time limit with doneMs 0, nor on an open command", async () => {
    const { dispatcher, strip, show } = setup();
    show({ doneMs: 0 });
    dispatcher.invoke("agent", "strip.hold", null).catch(() => {});
    for (const { options } of strip.calls) options.onAck!();
    await vi.advanceTimersByTimeAsync(48 * 3_600_000);
    expect(strip.calls.map(({ options }) => options.signal!.aborted)).toEqual([false, false]);
  });

  it("is cancelled by its caller, before and after the acknowledgement or before it began", async () => {
    const { strip, show } = setup();
    const early = show();
    early.cancel();
    await expect(early.acked).rejects.toMatchObject({ code: "cancelled" });
    strip.calls[0]!.resolve();
    await vi.advanceTimersByTimeAsync(0);
    const late = show();
    strip.calls[1]!.options.onAck!();
    await late.acked;
    late.cancel();
    await expect(late.done).rejects.toMatchObject({ code: "cancelled" });
    strip.calls[1]!.resolve();
    await vi.advanceTimersByTimeAsync(0);
    await expect(show({ signal: AbortSignal.abort() }).done).rejects.toMatchObject({ code: "cancelled" });
  });

  it("is cancelled by anyone under its number in the log, once", async () => {
    const { dispatcher, show, entry } = setup(), call = show();
    dispatcher.cancel(call.seq, "user");
    await expect(call.done).rejects.toMatchObject({ code: "cancelled", message: "Cancelled by user." });
    expect(entry()).toMatchObject({ seq: call.seq, error: { code: "cancelled" } });
    expect(() => dispatcher.cancel(call.seq, "user")).toThrow("not a running command");
    expect(() => dispatcher.cancel(99, "user")).toThrow("not a running command");
  });

  it("repeated by the app itself keeps the rules and stays out of the log", async () => {
    const { dispatcher, log, strip } = setup();
    await expect(dispatcher.repeat("app", "strip.off", null)).rejects.toMatchObject({ code: "unavailable" });
    const call = dispatcher.repeat("app", "strip.show", { seed: 1 });
    strip.calls[0]!.resolve(1);
    expect(await call).toBe(1);
    expect(log.all()).toEqual([]);
  });
});

describe("a command", () => {
  it("runs once at a time, and is free when its handler returned, not when its caller was answered", async () => {
    const { dispatcher, returned, strip, show, log } = setup(), onProgress = vi.fn(), onAck = vi.fn(), first = show({ onProgress, onAck });
    await expect(show().done).rejects.toMatchObject({ code: "busy", message: "strip.show is already running." });
    first.cancel();
    await expect(first.done).rejects.toMatchObject({ code: "cancelled" });
    expect(dispatcher.stopping()).toEqual(new Set(["strip.show"]));
    await expect(show().done).rejects.toMatchObject({ code: "busy", message: "strip.show was stopped but has not returned yet." });
    strip.calls[0]!.options.onAck!();
    strip.calls[0]!.options.onProgress!("late");
    expect([onAck.mock.calls, onProgress.mock.calls]).toEqual([[], []]);
    expect(log.all()[0]).toMatchObject({ status: "error", error: { code: "cancelled" } });
    strip.calls[0]!.resolve("late");
    await vi.advanceTimersByTimeAsync(0);
    expect(returned).toHaveBeenCalledOnce();
    expect(dispatcher.stopping().size).toBe(0);
    show();
    expect(strip.calls).toHaveLength(2);
  });

  it("that is open runs beside itself, up to a number for each caller", async () => {
    const { dispatcher, strip } = setup();
    const hold = (who: string) => { const call = dispatcher.request(who, "strip.hold", null); call.done.catch(() => {}); return call; };
    const mine = Array.from({ length: MAX_OPEN_CALLS }, () => hold("agent"));
    expect(strip.calls).toHaveLength(MAX_OPEN_CALLS);
    await expect(hold("agent").done).rejects.toMatchObject({ code: "busy" });
    hold("table");
    expect(strip.calls).toHaveLength(MAX_OPEN_CALLS + 1);
    mine[0]!.cancel();
    strip.calls[0]!.resolve();
    await vi.advanceTimersByTimeAsync(0);
    hold("agent");
    expect(strip.calls).toHaveLength(MAX_OPEN_CALLS + 2);
  });
});

describe("a provider that leaves", () => {
  it.each(["peer_gone", "app_closed"] as const)("fails the calls to it with %s and cancels those it made", async code => {
    const { dispatcher, listed, strip } = setup(), table = route(code);
    dispatcher.register("table", table, [{ name: "turn", unavailable: null }]);
    const to = dispatcher.request("agent", "table.turn", null), by = dispatcher.request("table", "strip.show", { seed: 1 });
    by.done.catch(() => {});
    table.calls[0]!.options.onAck!();
    await to.acked;
    dispatcher.drop("table", table);
    await expect(to.done).rejects.toMatchObject({ code });
    await expect(by.done).rejects.toMatchObject({ code: "cancelled" });
    expect(listed).toHaveBeenLastCalledWith({ peer: "table", list: [] }, table);
    expect(dispatcher.offers("table.turn")).toBe(false);
    expect(strip.calls).toHaveLength(1);
  });

  it("was replaced already: its late goodbye drops nothing", async () => {
    const { dispatcher, strip, show } = setup(), running = show(), next = route();
    dispatcher.register("strip", next, COMMANDS);
    await expect(running.done).rejects.toMatchObject({ code: "peer_gone" });
    dispatcher.drop("strip", strip);
    expect(dispatcher.offers("strip.show")).toBe(true);
    strip.calls[0]!.resolve();
    await vi.advanceTimersByTimeAsync(0);
    show();
    expect(next.calls).toHaveLength(1);
  });

  it("only sends a new list keeps its running calls", () => {
    const { dispatcher, strip, show } = setup();
    show();
    dispatcher.register("strip", strip, [{ name: "hold", unavailable: null, open: true }]);
    expect(strip.calls[0]!.options.signal!.aborted).toBe(false);
    expect([dispatcher.offers("strip.show"), dispatcher.opens("strip.hold"), dispatcher.opens("strip.show")]).toEqual([false, true, false]);
    expect(dispatcher.lists().map(({ peer }) => peer)).toEqual(["strip"]);
    expect(dispatcher.lists(strip)).toEqual([]);
  });
});
