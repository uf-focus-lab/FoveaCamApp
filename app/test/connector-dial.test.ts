// The app dials a peer: its address, its states, and that it is then like any other.

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { dialUrl } from "@lib/connector/dial-url";
import { agentContracts } from "@lib/agent/contracts";
import { DEFAULT_CONNECTOR_CONFIG } from "@lib/connector/types";
import { validateConnectorConfig } from "@lib/connector/validation";
import { ConnectorHub } from "../electron/connector-hub";
import { FakeTeleCanvas } from "./helpers/fake-telecanvas";

const canvases: FakeTeleCanvas[] = [], hubs: ConnectorHub[] = [];
const binding = { host: "127.0.0.1", port: 1, lan: false } as never;
beforeAll(() => { agentContracts(); });
afterEach(async () => {
  hubs.splice(0).forEach(hub => hub.setListener(DEFAULT_CONNECTOR_CONFIG, null, null));
  await Promise.all(canvases.splice(0).map(c => c.stop()));
});
async function canvas(legacy = false, listenAt = 0) {
  const it = new FakeTeleCanvas(legacy);
  canvases.push(it);
  return { it, port: await it.listen(listenAt) };
}
function hub(dial: string[], on = true) {
  const it = new ConnectorHub();
  hubs.push(it);
  const set = (list: string[], enabled: boolean) => it.setListener({ ...DEFAULT_CONNECTOR_CONFIG, dial: list, enabled }, enabled ? binding : null, null);
  set(dial, on);
  return { hub: it, set, dials: () => it.state().dials.map(({ state, fault, name }) => ({ state, code: fault?.code ?? null, name })) };
}
const at = (port: number) => `ws://127.0.0.1:${port}/connect`;
const connected = { state: "connected", code: null, name: "telecanvas" };
const log = (it: ConnectorHub) => it.log.all().filter(o => o.command === "connector:dial").map(o => `${o.status} ${o.error?.code ?? ""}`.trim());

describe("dialUrl", () => {
  it("reads every way to write one address", () => {
    for (const text of ["tv:8100", " http://tv:8100/ ", "ws://tv:8100/connect", "http://tv:8100/connect"]) expect(dialUrl(text)).toBe("ws://tv:8100/connect");
    expect(dialUrl("https://tv/")).toBe("wss://tv/connect");
  });

  it("refuses what is no address, and one that carries credentials", () => {
    for (const text of ["", "ftp://tv/", "http://", "http://me:pw@tv/"]) expect(() => dialUrl(text), text).toThrow(TypeError);
  });

  it("is what the settings keep, once each", () => {
    const { dial: _dial, ...older } = DEFAULT_CONNECTOR_CONFIG;
    expect(validateConnectorConfig(older as never).dial).toEqual([]);
    expect(validateConnectorConfig({ ...DEFAULT_CONNECTOR_CONFIG, dial: ["tv:1", "http://tv:1/"] }).dial).toEqual(["ws://tv:1/connect"]);
    expect(() => validateConnectorConfig({ ...DEFAULT_CONNECTOR_CONFIG, dial: ["ftp://tv/"] })).toThrow();
  });
});

describe("a dialled peer", () => {
  it("offers its commands like one that dialled in, and is in the log", async () => {
    const { port } = await canvas(), { hub: it, dials } = hub([at(port)]);
    await vi.waitFor(() => expect(it.state().peers[0]?.commands).toHaveLength(5));
    expect(dials()).toEqual([connected]);
    expect(it.state().peers).toMatchObject([{ name: "telecanvas", kind: "display", dial: at(port) }]);
    expect(await it.dispatcher.invoke("user", "telecanvas.describe", {})).toMatchObject({ primary: "v1" });
    expect(log(it)).toEqual(["done"]);
  });

  it("is not dialled while the connector is off, and is hung up on when it goes off", async () => {
    const { it: tv, port } = await canvas(), { hub: it, set, dials } = hub([at(port)], false);
    expect(dials()).toEqual([{ state: "idle", code: null, name: null }]);
    set([at(port)], true);
    await vi.waitFor(() => expect(dials()).toEqual([connected]));
    set([at(port)], false);
    expect(dials()).toEqual([{ state: "idle", code: null, name: null }]);
    await vi.waitFor(() => expect(it.state().peers).toEqual([]));
    await vi.waitFor(() => expect((tv as unknown as { sockets: Set<unknown> }).sockets.size).toBe(0));
  });

  it("names a server that is down and one that is no connector", async () => {
    const { it: gone, port } = await canvas();
    await gone.stop();
    canvases.length = 0;
    const old = await canvas(true), { hub: it, dials } = hub([at(port), at(old.port)]);
    await vi.waitFor(() => expect(dials().map(d => d.code)).toEqual(["unreachable", "not_a_connector"]));
    expect(it.state().peers).toEqual([]);
  });

  it("comes back by itself after it went away, and logs a lasting fault once", async () => {
    const first = await canvas(), { hub: it, dials } = hub([at(first.port)]);
    await vi.waitFor(() => expect(dials()).toEqual([connected]));
    await first.it.stop();
    canvases.length = 0;
    await vi.waitFor(() => expect(dials()[0]!.code).toBe("unreachable"), 3000);
    const tries = log(it).length;
    await canvas(false, first.port);
    await vi.waitFor(() => expect(dials()).toEqual([connected]), 6000);
    expect(log(it).length).toBeLessThanOrEqual(tries + 1);
  }, 12_000);

  it("gives its name to a newer peer and does not fight for it, and takes it back once free", async () => {
    const one = await canvas(), two = await canvas(), { hub: it, set, dials } = hub([at(one.port)]);
    await vi.waitFor(() => expect(dials()).toEqual([connected]));
    set([at(one.port), at(two.port)], true);
    await vi.waitFor(() => expect(dials()).toEqual([{ state: "error", code: "replaced", name: null }, connected]));
    expect(it.state().peers).toHaveLength(1);
    set([at(one.port)], true);
    await vi.waitFor(() => expect(dials()).toEqual([connected]));
  });

  it("is dialled for the TeleCanvas setting beside the connector's own list", async () => {
    const { port } = await canvas(), { hub: it } = hub([]);
    it.dialTeleCanvas(at(port));
    await vi.waitFor(() => expect(it.state().dials).toMatchObject([{ owner: "telecanvas", state: "connected" }]));
    it.dialTeleCanvas(null);
    expect(it.state().dials).toEqual([]);
  });
});
