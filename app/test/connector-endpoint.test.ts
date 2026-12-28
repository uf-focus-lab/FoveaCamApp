// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// One end of a connection that carries calls both ways: which message belongs to which call.

import { describe, expect, it, vi } from "vitest";
import { ConnectorEndpoint, type InvokeHandler } from "@lib/connector/endpoint";
import { ConnectorError } from "@lib/connector/types";

describe("call endpoint", () => {
  const invoke = { type: "invoke", id: 1, command: "x" } as const;

  it("refuses an invoke whose id is still running, and answers the running one", async () => {
    const post = vi.fn();
    let finish!: (value: unknown) => void;
    const handler = vi.fn<InvokeHandler>((_call, { ack }) => { ack(); return new Promise(resolve => { finish = resolve; }); });
    const endpoint = new ConnectorEndpoint(post, handler);
    endpoint.receive(invoke);
    expect(post).toHaveBeenLastCalledWith({ type: "ack", id: 1 });
    post.mockClear();
    endpoint.receive(invoke);
    expect(post.mock.calls).toEqual([[{ type: "error", id: null, code: "bad_message", message: "Call 1 is already running." }]]);
    finish("done");
    await vi.waitFor(() => expect(post).toHaveBeenLastCalledWith({ type: "done", id: 1, value: "done" }));
    expect(handler).toHaveBeenCalledOnce();
  });

  function caller() {
    const post = vi.fn();
    return { post, endpoint: new ConnectorEndpoint(post, vi.fn()) };
  }

  it("ignores progress before the ack, a second ack and everything after the completion", async () => {
    const { endpoint } = caller();
    const onAck = vi.fn(), onProgress = vi.fn();
    const done = endpoint.invoke("x", null, { onAck, onProgress });
    endpoint.receive({ type: "progress", id: 1, value: "early" });
    endpoint.receive({ type: "ack", id: 1 });
    endpoint.receive({ type: "ack", id: 1 });
    endpoint.receive({ type: "progress", id: 1, value: "half" });
    endpoint.receive({ type: "done", id: 1, value: "first" });
    endpoint.receive({ type: "done", id: 1, value: "second" });
    endpoint.receive({ type: "error", id: 1, code: "failed", message: "late" });
    endpoint.receive({ type: "progress", id: 1, value: "late" });
    await expect(done).resolves.toBe("first");
    expect(onAck).toHaveBeenCalledOnce();
    expect(onProgress).toHaveBeenCalledExactlyOnceWith("half");
  });

  it("fails a call completed without an ack", async () => {
    const { endpoint } = caller();
    const done = endpoint.invoke("x");
    endpoint.receive({ type: "done", id: 1, value: "v" });
    await expect(done).rejects.toMatchObject({ code: "no_ack" });
  });

  it("settles the two phases of a request apart, and a refusal ends both", async () => {
    const { post, endpoint } = caller();
    const first = endpoint.request("x");
    let done = false;
    void first.done.then(() => { done = true; });
    endpoint.receive({ type: "ack", id: 1 });
    await first.acked;
    expect(done).toBe(false);
    first.cancel();
    expect(post).toHaveBeenLastCalledWith({ type: "cancel", id: 1 });
    endpoint.receive({ type: "done", id: 1, value: 4 });
    await expect(first.done).resolves.toBe(4);
    const refused = endpoint.request("x");
    endpoint.receive({ type: "error", id: 2, code: "busy", message: "Busy." });
    await expect(refused.acked).rejects.toMatchObject({ code: "busy" });
    await expect(refused.done).rejects.toMatchObject({ code: "busy" });
  });

  it("runs nothing once closed", () => {
    const handler = vi.fn();
    const endpoint = new ConnectorEndpoint(vi.fn(), handler);
    endpoint.close(new ConnectorError("peer_gone", "Gone."));
    endpoint.receive(invoke);
    expect(handler).not.toHaveBeenCalled();
  });
});
