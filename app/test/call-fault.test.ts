import { expect, it } from "vitest";
import { ConnectorError, connectorError } from "../lib/connector/types";
import { Channel } from "../lib/orchestrator/protocol";
import { createEndpointPair } from "./fake-endpoint";

it("a rejected call keeps the fault code of its error", async () => {
  const [near, far] = createEndpointPair();
  const caller = new Channel(near), server = new Channel(far);
  server.handle("coded", () => { throw new ConnectorError("not_settled", "The mirror still moves."); });
  server.handle("plain", () => { throw new Error("no"); });
  await expect(caller.request("coded", null).catch(connectorError)).resolves.toMatchObject({ code: "not_settled", message: "The mirror still moves." });
  await expect(caller.request("plain", null).catch(connectorError)).resolves.toMatchObject({ code: "failed", message: "no" });
});
