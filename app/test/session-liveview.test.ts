// Single-capture (liveview) holds at most one lease: a lease that lands after
// the window closed or after a newer serial was picked is released, and
// drained() covers the in-flight open.

import { describe, expect, it, vi } from "vitest";
import { Channel, topic } from "@lib/orchestrator/protocol";
import { createEndpointPair, flush } from "./fake-endpoint";

const ctl = vi.hoisted(() => ({
  opens: [] as Array<{ serial: string; resolve: () => void; released: boolean }>,
}));

vi.mock("@orchestrator/camera", () => ({ listCameraInfo: async () => [] }));
vi.mock("@orchestrator/registry", () => ({
  acquire: (serial: string) =>
    new Promise((resolve) => {
      const open = {
        serial,
        released: false,
        resolve: () => resolve({ camera: { serial, getFeatureInt: () => 16 }, release: () => (open.released = true) }),
      };
      ctl.opens.push(open);
    }),
  retryUntil: async (fn: () => Promise<unknown>, o?: { signal?: AbortSignal }) =>
    o?.signal?.aborted ? null : fn(),
}));

import { graphReport } from "@orchestrator/graph";
import liveViewSession from "@modules/single-capture/session";

async function settle() {
  for (let i = 0; i < 8; i++) await flush();
}

function setup() {
  ctl.opens.length = 0;
  const session = liveViewSession();
  const [a, b] = createEndpointPair();
  const server = new Channel(a);
  const client = new Channel(b);
  session.attach(server);
  session.subscribe(server);
  const select = (serial: string) =>
    client.emit(topic.setState("liveview"), { key: "serial", value: serial });
  return { session, server, select };
}

const held = () => ctl.opens.filter((o) => !o.released);

describe("liveview lease lifetime", () => {
  it("a lease that lands after close is released before drained() resolves", async () => {
    const h = setup();
    h.select("A");
    await settle();
    expect(ctl.opens).toHaveLength(1);

    h.session.unsubscribe(h.server);
    const drained = h.session.drained();
    ctl.opens[0]!.resolve();
    await drained;
    expect(held()).toHaveLength(0);
  });

  it("drained() covers a superseded open still in flight", async () => {
    const h = setup();
    h.select("A");
    await settle();
    h.select("");
    await settle();

    h.session.unsubscribe(h.server);
    let done = false;
    const drained = h.session.drained().then(() => (done = true));
    await settle();
    expect(done).toBe(false);
    ctl.opens[0]!.resolve();
    await drained;
    expect(held()).toHaveLength(0);
  });

  it("A → B → A keeps only the last lease", async () => {
    const h = setup();
    for (const serial of ["A", "B", "A"]) {
      h.select(serial);
      await settle();
    }
    expect(ctl.opens.map((o) => o.serial)).toEqual(["A", "B", "A"]);
    for (const o of ctl.opens) o.resolve();
    await settle();
    expect(held()).toEqual([ctl.opens[2]]);
    expect(graphReport().map(({ id }) => id)).toEqual(["camera/A", "camera/A/convert"]);

    h.session.unsubscribe(h.server);
    await h.session.drained();
    expect(held()).toHaveLength(0);
    expect(graphReport()).toEqual([]);
  });
});
