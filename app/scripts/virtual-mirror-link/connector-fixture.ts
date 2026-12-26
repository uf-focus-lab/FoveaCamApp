// A bridge that plays the connector hub: `?connector=disabled|idle|error|agent|one|three|burst|platform|platforms|dials`,
// with `&view=window` for the log window and `&update=X.Y.Z` for the release mark. Settings, code access and run buttons answer.
import type { FoveaBridge } from "../../electron/bridge";
import type { AgentStatus } from "../../lib/agent/types";
import { isRunning, NO_CONNECTOR } from "../../src/connector/model";
import type { CommandSummary, ConnectorConfig, ConnectorDial, ConnectorPeer, ConnectorState, Operation } from "../../lib/connector/types";

const SCENARIOS = ["disabled", "idle", "error", "agent", "one", "three", "burst", "platform", "platforms", "dials"] as const;
type Scenario = typeof SCENARIOS[number];
const command = (name: string, unavailable: string | null = null, runnable = false, description = "", moves = false): CommandSummary =>
  ({ name, unavailable, runnable, description, moves });

const strip: ConnectorPeer = {
  name: "strip-1", kind: "strip", dial: null, address: "192.168.1.31", connectedAt: Date.now() - 754_000,
  commands: [command("describe", null, true, "The pattern now shown"), command("show"), command("randomize", null, true, "Show a new random pattern")],
};
const platform: ConnectorPeer = {
  name: "tristepper", kind: "platform", dial: null, address: "192.168.1.44", connectedAt: Date.now() - 68_000,
  commands: [command("moveTo", "Homing"), command("limits", null, true), command("stop", null, true, "Stop every axis now")],
};
const bench: ConnectorPeer = {
  name: "bench-notebook-with-a-long-name", kind: "notebook", dial: null, address: "192.168.1.50", connectedAt: Date.now() - 4_000, commands: [],
};
const canvas: ConnectorPeer = {
  name: "telecanvas", kind: "display", address: "192.168.1.60", dial: "ws://192.168.1.60:8100/connect", connectedAt: Date.now() - 95_000,
  commands: ["describe", "watch", "show", "clear", "identify", "calibration"].map(name => command(name, null, name !== "show")),
};
const dials: ConnectorDial[] = [
  { url: canvas.dial!, owner: "telecanvas", state: "connected", fault: null, name: canvas.name },
  { url: "ws://bench.local:9000/connect", owner: "settings", state: "error", fault: { code: "unreachable", message: "connect ECONNREFUSED 192.168.1.9:9000" }, name: null },
  { url: "ws://192.168.1.61:9000/connect", owner: "settings", state: "connecting", fault: null, name: null },
  { url: "ws://192.168.1.62:9000/connect", owner: "settings", state: "error", fault: { code: "replaced", message: "A newer connection with the same name took over." }, name: null },
];
const controller = { name: "controller", commands: [command("enable", null, true, "", true), command("disable", null, true)] };
const apps: ConnectorState["apps"] = [{ name: "mirror-link", commands: [
  command("getConfig", null, true), command("setConfig", null, false, "", true), command("startScan", null, true, "", true),
  command("stopScan", null, true), command("capture", "scan stopped"), command("annotate", "no recording is running"),
] }, controller];
const extrinsicApps: ConnectorState["apps"] = [controller, { name: "calibrate-extrinsic", commands: [
  command("capture", "a calibration sequence is running", true), command("findLimits", "a calibration sequence is running", false, "", true),
  command("runZigzag", "a calibration sequence is running", false, "", true), command("stopSequence", null, true),
] }];

function sampleOperations(count: number): Operation[] {
  const start = Date.now() - count * 420;
  return Array.from({ length: count }, (_, i): Operation => {
    const base = { seq: i + 1, t: start + i * 420 };
    if (i === count - 1) return { ...base, who: "mirror-link", command: "tristepper.moveTo", args: { pan: 12.5, tilt: -3 }, status: "acked", ackedAfterMs: 11, progress: { pan: 8.1, tilt: -2.2 } };
    if (i === count - 2) return { ...base, who: "user", command: "strip-1.randomize", args: null, status: "sent" };
    if (i === count - 4) return { ...base, who: "mirror-link", command: "strip-1.show", args: { seed: 7 }, status: "error", durationMs: 2000, error: { code: "no_ack", message: "No acknowledgement within 2000 ms." } };
    if (i % 17 === 9) return { ...base, who: "strip-1", command: "mirror-link.capture", args: { note: `{"seed":${4711 + i}}` }, status: "error", durationMs: 2, error: { code: "unavailable", message: "scan stopped" } };
    if (i % 23 === 5) return { ...base, who: "agent", command: "agent:execute", args: { code: "return session.telemetry" }, status: "done", ackedAfterMs: 2, durationMs: 14, result: { omittedBytes: 18_233 } };
    return i % 2
      ? { ...base, who: "strip-1", command: "mirror-link.capture", args: { note: `{"seed":${4711 + i}}` }, status: "done", ackedAfterMs: 2, durationMs: 180 + i % 40, result: { sample: i, path: `/runs/2026-12-24/saw-60/${i}.fcap` } }
      : { ...base, who: "mirror-link", command: "strip-1.describe", args: null, status: "done", ackedAfterMs: 2, durationMs: 6 + i % 5, result: { kind: "random", seed: 4711 + i } };
  });
}

function scenarioState(scenario: Scenario): ConnectorState {
  const config: ConnectorConfig = { enabled: scenario !== "disabled", scope: ["three", "burst"].includes(scenario) ? "lan" : "local", port: 17420, dial: scenario === "dials" ? dials.slice(1).map(({ url }) => url) : [] };
  const peers = { dials: [canvas, strip], platform: [platform], platforms: [platform, { ...platform, name: "gimbal" }], one: [strip], three: [strip, platform, bench], burst: [strip, platform, bench] }[scenario as string] ?? [];
  const error = scenario === "error" ? "Port 17420 is already in use" : null;
  return listen({ ...NO_CONNECTOR, config, error, peers, dials: scenario === "dials" ? dials : [], apps, lastTrafficAt: peers.length ? Date.now() : null }, scenario === "agent");
}

function listen(state: ConnectorState, http = false): ConnectorState {
  const { config } = state;
  const running = config.enabled && !state.error;
  const dial = (url: string, owner: ConnectorDial["owner"]): ConnectorDial => {
    const known = state.dials.find(dial => dial.url === url);
    return known && known.state !== "idle" && running ? known : { url, owner, state: running ? "connecting" : "idle", fault: null, name: null };
  };
  const dials = [...state.dials.filter(({ owner }) => owner === "telecanvas").map(({ url }) => dial(url, "telecanvas")), ...config.dial.map(url => dial(url, "settings"))];
  if (!config.enabled || state.error) return { ...state, activity: "disabled", urls: [], peers: [], dials };
  const hosts = config.scope === "lan" ? ["127.0.0.1", "169.254.41.7", "192.168.100.120"] : ["127.0.0.1"];
  return { ...state, dials, activity: state.peers.length || http ? "active" : "idle", urls: hosts.map(host => `ws://${host}:${config.port}/connect`) };
}

export function installConnectorFixture(bridge: FoveaBridge, name: string | null, logged?: Operation[]) {
  const scenario = SCENARIOS.find(known => known === name) ?? "disabled";
  let state = { ...scenarioState(scenario), ...(logged && { apps: extrinsicApps }) };
  let agent: AgentStatus = { enabled: false, host: null, port: null, lan: false, connections: 0 };
  let watching = false;
  const operations = logged ?? (state.peers.length ? sampleOperations(scenario === "one" ? 5 : 320) : []);
  if (scenario === "agent") operations.push(
    { seq: 1, t: Date.now() - 9000, who: "agent", command: "agent:launch", args: { app: "mirror-link" }, status: "done", ackedAfterMs: 2, durationMs: 2140, result: null },
    { seq: 2, t: Date.now() - 4000, who: "agent", command: "mirror-link.getConfig", args: null, status: "done", ackedAfterMs: 2, durationMs: 3, result: { linked: true } });
  const listeners = {
    state: new Set<(state: ConnectorState) => void>(), log: new Set<(batch: Operation[]) => void>(), agent: new Set<(status: AgentStatus) => void>(),
  };
  const subscribe = <T>(set: Set<T>) => (listener: T) => { set.add(listener); return () => { set.delete(listener); }; };
  const push = (next: ConnectorState) => { state = next; for (const listener of listeners.state) listener(state); return state; };
  function setCode(enabled: boolean) {
    agent = enabled ? { ...agent, enabled, host: "127.0.0.1", port: state.config.port } : { ...agent, enabled };
    push({ ...state, code: enabled });
    return agent;
  }
  function record(operation: Operation) {
    operations[operation.seq - 1] = operation;
    if (watching) for (const listener of listeners.log) listener([operation]);
    push({ ...state, lastTrafficAt: Date.now() });
  }
  function simulate(who: string, command: string, ms: number) {
    const started: Operation = { seq: operations.length + 1, t: Date.now(), who, command, args: null, status: "sent" };
    record(started);
    const acked: Operation = { ...started, status: "acked", ackedAfterMs: 120 };
    setTimeout(() => operations[started.seq - 1]?.status === "sent" && record(acked), 120);
    setTimeout(() => operations[started.seq - 1]?.status === "acked" && record({ ...acked, durationMs: ms, ...(command.endsWith("mirror-link.capture") && started.seq % 9 === 0
      ? { status: "error", error: { code: "timeout", message: "Acknowledged but not completed within 60000 ms." } }
      : { status: "done", result: { seq: started.seq } }) }), ms);
  }
  if (scenario === "burst") setInterval(() => simulate("strip-1", "mirror-link.capture", 250), 400);

  const query = new URLSearchParams(location.search), update = query.get("update");
  Object.assign(bridge, {
    getHardwareAlarm: async () => null,
    getAvailableUpdate: async () => update ? { version: update, url: "" } : null,
    onUpdateAvailable: () => () => {},
    openUpdatePage: async () => {},
    getConnectorState: async () => state,
    applyConnectorSettings: async patch => {
      if (patch.port === 1) {
        push({ ...state, error: "Port 1 is already in use" });
        throw new Error(state.error!);
      }
      setCode(false);
      return push(listen({ ...state, error: null, config: { ...state.config, ...patch } }));
    },
    watchConnectorLog: async on => { watching = on; return on ? [...operations] : []; },
    redialConnectorPeer: async url => { push({ ...state, dials: state.dials.map(dial => dial.url === url ? { ...dial, state: "connecting" as const, fault: null } : dial) }); },
    exportConnectorLog: async () => true,
    invokeConnectorCommand: async command => simulate("user", command, 900),
    cancelConnectorOperation: async seq => {
      const operation = operations[seq - 1];
      if (!operation || !isRunning(operation)) throw new Error(`Operation ${seq} is not a running command.`);
      record({ ...operation, status: "error", durationMs: Date.now() - operation.t, error: { code: "cancelled", message: "Cancelled by user." } });
    },
    onConnectorState: subscribe(listeners.state),
    onConnectorOperations: subscribe(listeners.log),
    getAgentStatus: async () => agent,
    enableAgent: async () => setCode(true),
    disableAgent: async () => setCode(false),
    copyAgentConnection: async () => {}, // Simulate success without the system clipboard.
    onAgentStatus: subscribe(listeners.agent),
  } satisfies Partial<FoveaBridge>);
  if (query.has("code")) setCode(true);
}

export async function mountConnectorPreview(query: URLSearchParams) {
  const noop = () => () => {};
  window.foveaBridge = new Proxy({}, { get: (target, key) => Reflect.get(target, key) ?? noop }) as FoveaBridge;
  installConnectorFixture(window.foveaBridge, query.get("connector"));
  const { bootWindow } = await import("../../src/windows/boot");
  const { default: root } = query.get("view") === "window"
    ? await import("../../src/windows/ConnectorWindow.vue") : await import("./ConnectorSamples.vue");
  bootWindow(root);
}
