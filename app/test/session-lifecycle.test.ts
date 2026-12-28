// What starts and ends a session's visit, and what windows that come and go do to it.

import { describe, expect, it, vi } from "vitest";
import { defineSession } from "@orchestrator/runtime";
import { Channel, cmd, defineContract, topic } from "@lib/orchestrator/protocol";
import { createEndpointPair, flush } from "./fake-endpoint";

const testContract = defineContract({
  state: {},
  telemetry: { ready: false as boolean },
  frames: [] as const,
  commands: { ping: cmd<void, string>() },
});

// A `Channel` needs a real `Endpoint`, but these tests never need the other
// side to actually receive anything (session-side effects, e.g. state/
// telemetry seeding on subscribe, are fire-and-forget `emit` calls) — so
// discarding the peer half of the pair is fine.
function fakeChannel(): Channel {
  const [ep] = createEndpointPair();
  return new Channel(ep);
}

function channelPair(): { client: Channel; server: Channel } {
  const [epClient, epServer] = createEndpointPair();
  return {
    client: new Channel(epClient),
    server: new Channel(epServer),
  };
}

function testSession(hooks: { activate?: () => void; idle?: () => void }) {
  return defineSession("test", testContract, () => ({
    commands: { async ping() { return "pong"; } },
    ...hooks,
  }));
}

describe("session lifecycle", () => {
  it("opens once, when the visit starts, and not for a view", () => {
    const activate = vi.fn();
    const session = testSession({ activate });
    session.subscribe(fakeChannel());
    expect(activate).not.toHaveBeenCalled();
    session.open();
    session.open();
    expect(activate).toHaveBeenCalledTimes(1);
  });

  it("goes on when every window left, and ends when it is told to", () => {
    const activate = vi.fn(), idle = vi.fn();
    const session = testSession({ activate, idle });
    const window = fakeChannel(), reloaded = fakeChannel();
    session.attach(window);
    session.subscribe(window, 1);
    session.open();
    session.unsubscribe(window, 1);
    session.detach(window);
    session.attach(reloaded);
    session.subscribe(reloaded, 1);
    expect([activate.mock.calls.length, idle.mock.calls.length]).toEqual([1, 0]);
    session.releaseResources();
    session.dispose();
    expect(idle).toHaveBeenCalledTimes(1);
  });

  it("ends nothing that did not start", () => {
    const idle = vi.fn();
    testSession({ idle }).releaseResources();
    expect(idle).not.toHaveBeenCalled();
  });

  it("sends to a window while one of its views is left", async () => {
    const session = testSession({}), { client, server } = channelPair(), seen: boolean[] = [];
    client.on(topic.telemetry("test"), (patch: { ready: boolean }) => seen.push(patch.ready));
    session.subscribe(server, 1);
    session.subscribe(server, 2);
    session.unsubscribe(server, 1);
    session.telemetry({ ready: true });
    session.unsubscribe(server, 2);
    session.telemetry({ ready: false });
    await flush();
    expect(seen).toEqual([true]);
  });

  it("tells how an opening ended, and nothing of one given up", async () => {
    const opened = vi.fn(), gate = Promise.withResolvers<void>();
    let fails = true;
    const session = defineSession("test", testContract, (s) => ({
      commands: { async ping() { return "pong"; } },
      async activate() { if (fails) s.fail("No cameras"); else await gate.promise; },
    })).onOpened(opened);
    session.open();
    await flush();
    expect(opened.mock.calls).toEqual([["No cameras"]]);
    fails = false;
    for (let again = 0; again < 2; again++) {
      session.offerReopen();
      session.reopen();
    }
    gate.resolve();
    await flush();
    expect(opened.mock.calls).toEqual([["No cameras"], [null]]);
  });

  it("resetTelemetry() republishes the contract defaults", async () => {
    const session = testSession({});
    const p = channelPair();
    const seen: boolean[] = [];

    p.client.on(topic.telemetry("test"), (patch: { ready?: boolean }) => {
      if ("ready" in patch) seen.push(patch.ready!);
    });
    session.subscribe(p.server);
    await flush();
    session.telemetry({ ready: true });
    await flush();
    session.resetTelemetry();
    await flush();

    expect(seen).toEqual([testContract.telemetry.ready, true, testContract.telemetry.ready]);
  });
});
