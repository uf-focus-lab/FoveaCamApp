import { afterEach, describe, expect, it, vi } from "vitest";
import { effectScope } from "vue";
import type { ConnectorPeer, ConnectorState, Operation } from "@lib/connector/types";
import { LOG_CAPACITY } from "@lib/connector/log";
import {
  commandGroups, connectUrls, formatDuration, formatElapsed, involves, lastOperationOf, mergeOperations, NO_CONNECTOR, operationStatus, participants,
  plugGlyph, reachOf, reachPatch, seenBy, stoppable,
} from "@src/connector/model";
import { ARMED_MS, useArmed } from "@src/connector/arm";

const peer = (name: string, commands: ConnectorPeer["commands"] = []): ConnectorPeer =>
  ({ name, kind: "strip", dial: null, address: "10.0.0.2", connectedAt: 0, commands });
const state = (patch: Partial<ConnectorState>): ConnectorState => ({ ...NO_CONNECTOR, ...patch });
const on = { ...NO_CONNECTOR.config, enabled: true };
const urls = ["ws://127.0.0.1:17420/connect"];
const operation = (seq: number, patch: Partial<Operation> = {}): Operation =>
  ({ seq, t: seq, who: "strip", command: "mirror-link.capture", args: null, status: "done", ...patch });

describe("titlebar plug", () => {
  it("tells the states apart by shape, not only by colour", () => {
    const shapes = [
      state({}),
      state({ config: on, activity: "idle", urls }),
      state({ config: on, activity: "active", urls, peers: [peer("strip")] }),
      state({ config: on, activity: "active", urls }),
      state({ config: on, error: "Port 17420 is already in use" }),
      state({ config: on, activity: "idle", urls, error: "Port 9 is already in use" }),
    ].map(plugGlyph);
    expect(shapes.map(({ plug, mark }) => `${plug} ${mark}`)).toEqual(["hollow none", "solid none", "solid count", "solid dot", "hollow fault", "solid fault"]);
    expect(shapes.map(({ title }) => title)).toEqual([
      "Connector · off", `Connector · idle · ${urls[0]}`, `Connector · strip · ${urls[0]}`, `Connector · agent · ${urls[0]}`,
      "Connector · Port 17420 is already in use", "Connector · Port 9 is already in use",
    ]);
  });
});

describe("exposure", () => {
  const lan = { ...on, scope: "lan" as const }, marks = (patch: Partial<ConnectorState>) => plugGlyph(state({ activity: "idle", urls, ...patch }));
  it("marks a plug that lets in the LAN or code, and names each", () => {
    expect(marks({ config: on })).toMatchObject({ lan: false, code: false });
    expect(marks({ config: lan })).toMatchObject({ lan: true, code: false, mark: "none", title: expect.stringMatching(/\nLAN on/) });
    expect(marks({ config: on, code: true })).toMatchObject({ lan: false, code: true, title: expect.stringMatching(/\nCode on/) });
    expect(marks({ config: lan, code: true, activity: "active", peers: [peer("strip")] })).toMatchObject({ lan: true, code: true, mark: "count", title: expect.stringMatching(/LAN on.*\nCode on/) });
  });
  it("says nothing while nothing listens", () => {
    expect(marks({ config: { ...lan, enabled: false }, activity: "disabled", urls: [], code: true })).toMatchObject({ lan: false, code: false, title: "Connector · off" });
  });
  it("reads and writes the switch as one choice", () => {
    expect([reachOf(NO_CONNECTOR.config), reachOf(on), reachOf(lan)]).toEqual(["off", "local", "lan"]);
    expect([reachPatch("off"), reachPatch("lan")]).toEqual([{ enabled: false }, { enabled: true, scope: "lan" }]);
  });
});

describe("connect address", () => {
  it("splits every listening address around its port, and predicts one while off", () => {
    expect(connectUrls(state({ urls: ["ws://10.0.0.1:9/connect", ...urls] }))).toEqual([
      { host: "10.0.0.1", path: "/connect" }, { host: "127.0.0.1", path: "/connect" }]);
    expect(connectUrls(state({ urls: ["ws://10.0.0.1:5123/connect"], config: { ...on, port: 0 } }))).toEqual([{ host: "10.0.0.1", path: "5123/connect" }]);
    expect(connectUrls(state({}))).toEqual([{ host: "127.0.0.1", path: "/connect" }]);
  });
});

describe("operation log", () => {
  it("replaces an entry with the same seq and appends the rest in order", () => {
    const running = operation(2, { status: "acked" });
    const log = mergeOperations([operation(1), running], [operation(3), operation(2)]);
    expect(log.map(({ seq, status }) => [seq, status])).toEqual([[1, "done"], [2, "done"], [3, "done"]]);
  });

  it("puts a backlog under pushes that arrived first", () => {
    const pushed = [operation(2, { status: "done" }), operation(3)];
    expect(mergeOperations([operation(1), operation(2, { status: "acked" })], pushed).map(({ status }) => status)).toEqual(["done", "done", "done"]);
  });

  it("keeps the newest entries", () => {
    const full = Array.from({ length: LOG_CAPACITY }, (_, i) => operation(i + 1));
    const log = mergeOperations(full, [operation(LOG_CAPACITY + 1)]);
    expect([log.length, log[0].seq]).toEqual([LOG_CAPACITY, 2]);
  });

  it("filters by caller or provider, never by a shared prefix", () => {
    const call = operation(1, { who: "mirror-link", command: "strip.describe" });
    expect(["mirror-link", "strip", "str"].map(name => involves(call, name))).toEqual([true, true, false]);
    expect(lastOperationOf([call, operation(2, { who: "agent", command: "agent:execute" })], "strip")).toBe(call);
    expect(participants(state({ peers: [peer("strip")] }), [call, operation(2, { who: "agent" })])).toEqual(["strip", "mirror-link", "agent"]);
  });

  it("tells what a participant called from what was called on it", () => {
    const call = operation(1, { who: "mirror-link", command: "strip.describe" });
    expect(seenBy(call, "mirror-link")).toEqual({ arrow: "→", command: "strip.describe" });
    expect(seenBy(call, "strip")).toEqual({ arrow: "←", command: "describe" });
  });

  it("formats durations", () => {
    expect([formatDuration(6.4), formatDuration(1234), formatDuration(61_000), formatElapsed(12_900)]).toEqual(["6 ms", "1.2 s", "1:01 m", "12 s"]);
  });
});

describe("command groups", () => {
  it("lists apps before peers and gives the reason a command cannot be called", () => {
    const groups = commandGroups(state({
      peers: [peer("strip", [{ name: "describe", unavailable: null, runnable: true, description: "Shown pattern" }]), peer("empty")],
      apps: [{ name: "mirror-link", commands: [{ name: "capture", unavailable: "The controller is off", runnable: false, description: "One sample" }] }],
    }));
    expect(groups.map(({ owner, peer }) => [owner, peer])).toEqual([["mirror-link", false], ["strip", true]]);
    expect(groups[0].commands[0]).toMatchObject({ id: "mirror-link.capture", available: false, title: "The controller is off" });
    expect(groups[1].commands[0]).toMatchObject({ id: "strip.describe", available: true, title: "Shown pattern", label: "describe", runnable: true });
    expect(groups[0].commands[0]!.label).toBe("capture…");
  });
});

describe("arm, then run", () => {
  afterEach(() => { vi.useRealTimers(); });
  const setup = () => {
    vi.useFakeTimers();
    const scope = effectScope();
    return { scope, ...scope.run(useArmed)! };
  };

  it("runs a command that moves nothing at once", () => {
    const { armed, press } = setup();
    expect([press("strip.describe", false), armed.value]).toEqual([true, null]);
  });

  it("runs a moving command on the second click within 3 s", () => {
    const { armed, press } = setup();
    expect([press("controller.enable", true), armed.value]).toEqual([false, "controller.enable"]);
    vi.advanceTimersByTime(ARMED_MS - 1);
    expect([press("controller.enable", true), armed.value]).toEqual([true, null]);
  });

  it("forgets the first click after 3 s, and when another command is clicked", () => {
    const { armed, press } = setup();
    press("controller.enable", true);
    vi.advanceTimersByTime(ARMED_MS);
    expect(armed.value).toBeNull();
    expect(press("controller.enable", true)).toBe(false);
    expect(press("table.home", true)).toBe(false);
    expect(armed.value).toBe("table.home");
    press("strip.describe", false);
    expect(armed.value).toBeNull();
  });

  it("leaves no timer behind when the popup closes", () => {
    const { scope, press } = setup();
    press("controller.enable", true);
    scope.stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("stop and busy", () => {
  it("offers Stop for running commands, never for Agent operations", () => {
    expect([operation(1, { status: "sent" }), operation(1, { status: "acked" }), operation(2), operation(3, { status: "acked", command: "agent:execute" })].map(stoppable)).toEqual([true, true, false, false]);
  });

  it("counts neither a busy answer nor a call stopped on purpose as a fault", () => {
    const error = { code: "busy", message: "strip.show was stopped but has not returned yet." };
    const busy = operation(1, { t: 1000, command: "strip.show", status: "error", error });
    expect(operationStatus(busy)).toBe("warning");
    expect(operationStatus({ status: "error", error: { code: "cancelled", message: "" } })).toBe("idle");
    expect(operationStatus({ status: "error", error: { code: "no_ack", message: "" } })).toBe("fault");
    expect((["sent", "acked", "done"] as const).map(status => operationStatus({ status }))).toEqual(["pending", "pending", "ok"]);
  });
});
