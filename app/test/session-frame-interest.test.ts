import { expect, it, vi } from "vitest";
import { defineSession } from "@orchestrator/runtime";
import { Channel, defineContract, topic } from "@lib/orchestrator/protocol";
import { createEndpointPair, flush } from "./fake-endpoint";

const contract = defineContract({ state: {}, telemetry: {}, frames: ["view"] as const, commands: {} });

function setup() {
  const session = defineSession("interest", contract, () => ({ commands: {} }));
  const [epClient, epServer] = createEndpointPair();
  const client = new Channel(epClient);
  const server = new Channel(epServer);
  session.attach(server);
  session.subscribe(server);
  const changed = vi.fn();
  session.onFrameInterestChange(changed);
  return { session, client, server, changed };
}

it("holds a frame topic while any reader is mounted and withdraws it after the last", async () => {
  const { session, client, server, changed } = setup();
  const t = topic.frame("interest", "view");
  const first = client.declareFrameInterest(t);
  const second = client.declareFrameInterest(t);
  await flush();
  expect(session.frameInterested("view")).toBe(true);
  expect(changed).toHaveBeenCalledTimes(1);

  first();
  first();
  await flush();
  expect(server.hasFrameInterest(t)).toBe(true);

  second();
  await flush();
  expect(server.hasFrameInterest(t)).toBe(false);
  expect(session.frameInterested("view")).toBe(false);
  expect(changed).toHaveBeenCalledTimes(2);

  client.declareFrameInterest(t);
  await flush();
  expect(session.frameInterested("view")).toBe(true);
});
