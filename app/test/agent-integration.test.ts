import { describe, it, expect, vi } from "vitest";
import { AgentInstanceRequests, AgentMainExecution, isTrustedAgentURL, agentCliStartup, withoutAgentCliOptions } from "../electron/agent-integration";
import type { InstanceView } from "../electron/orchestrator-instances";

const agentOptions = (argv: string[]) => agentCliStartup(argv)?.agent ?? null;

function fixture(timeout = 100) {
  const postMessage = vi.fn();
  const instances = new Map<string, InstanceView>([["hw-1", { id: "hw-1", sessionName: "app", phase: "live", hardwareCleared: true, proc: { postMessage } }]]);
  const rpc = new AgentInstanceRequests(id => instances.get(id) ?? null, timeout);
  return { rpc, instances, postMessage };
}
describe("explicit launch opt-in", () => {
  it("defaults off, including a restored window launch", () => {
    expect(agentOptions(["electron", "app", "--restore-windows"])).toBeNull();
    expect(agentOptions(["app", "--agent-api"])).toEqual({ lan: false, port: 0, allowedOrigins: [] });
  });
  it("requires explicit enable and explicit LAN address", () => {
    expect(() => agentOptions(["--agent-api-port=1234"])).toThrow();
    expect(() => agentOptions(["--agent-api", "--agent-api-host=example.com"])).toThrow();
    expect(() => agentOptions(["--agent-api", "--agent-api-port=-1"])).toThrow();
    expect(agentOptions(["--agent-api", "--agent-api-host=0.0.0.0", "--agent-api-port=1234", "--agent-api-origin=http://localhost:3000"])).toEqual({ lan: true, port: 1234, allowedOrigins: ["http://localhost:3000"] });
  });
  it("removes opt-in from relaunch arguments", () => {
    const args = withoutAgentCliOptions(["app", "--agent-api", "--agent-api-host=0.0.0.0", "--agent-api-port=1234", "file.fcap"]);
    expect(args).toEqual(["app", "file.fcap"]);
    expect(agentOptions(args)).toBeNull();
  });
  it("only overrides listener settings named in validated CLI flags", () => {
    expect(agentCliStartup(["app", "--agent-api"])?.listener).toEqual({ enabled: true });
    expect(agentCliStartup(["app", "--agent-api", "--agent-api-port=0"])?.listener).toEqual({ enabled: true, port: 0 });
    expect(agentCliStartup(["app", "--agent-api", "--agent-api-host=127.0.0.1"])?.listener).toEqual({ enabled: true, scope: "local" });
    expect(() => agentCliStartup(["app", "--agent-api", "--agent-api-host=0.0.0.0", "--agent-api-origin=*"])).toThrow();
  });
});
describe("instance-pinned authoritative RPC", () => {
  it("returns actual code execution results and ignores other instance replies", async () => {
    const { rpc, postMessage } = fixture();
    const pending = rpc.request("hw-1", { kind: "execute", code: "return 42" });
    const message = postMessage.mock.calls[0][0];
    expect(message.operation).toEqual({ kind: "execute", code: "return 42" });
    rpc.receive("hw-2", { type: "agent:result", id: message.id, ok: true, value: 99 });
    rpc.receive("hw-1", { type: "agent:result", id: message.id, ok: true, value: 42 });
    await expect(pending).resolves.toBe(42);
  });
  it("rejects exited IDs and never redirects to a new app instance", async () => {
    const { rpc, instances, postMessage } = fixture();
    const pending = rpc.request("hw-1", { kind: "sessions" });
    rpc.rejectInstance("hw-1"); instances.delete("hw-1");
    await expect(pending).rejects.toMatchObject({ code: "stale_instance", status: 410 });
    await expect(rpc.request("hw-1", { kind: "sessions" })).rejects.toMatchObject({ code: "stale_instance" });
    expect(postMessage).toHaveBeenCalledTimes(1);
  });
  it("rejects draining instances and disable releases all pending requests", async () => {
    const { rpc, instances } = fixture();
    const pending = rpc.request("hw-1", { kind: "sessions" }); rpc.disable();
    await expect(pending).rejects.toMatchObject({ code: "disabled" });
    instances.set("hw-1", { ...instances.get("hw-1")!, phase: "draining" });
    await expect(rpc.request("hw-1", { kind: "sessions" })).rejects.toMatchObject({ code: "stale_instance" });
  });
  it("bounds pending calls and times out without retargeting", async () => {
    vi.useFakeTimers();
    try {
      const { rpc } = fixture(10);
      const requests = Array.from({ length: 16 }, () => rpc.request("hw-1", { kind: "sessions" }));
      const outcomes = Promise.allSettled(requests);
      await expect(rpc.request("hw-1", { kind: "sessions" })).rejects.toMatchObject({ code: "busy" });
      await vi.advanceTimersByTimeAsync(10);
      for (const result of await outcomes) expect(result).toMatchObject({ status: "rejected", reason: { code: "timeout" } });
    } finally { vi.useRealTimers(); }
  });
});


describe("trusted main execution", () => {
  it("returns immediate and awaited code results using the named context", async () => {
    const execution = new AgentMainExecution(() => ({ instances: () => ["hw-1"] }));
    await expect(execution.execute("return 6 * 7")).resolves.toBe(42);
    await expect(execution.execute("return await Promise.resolve(api.instances())")).resolves.toEqual(["hw-1"]);
  });
  it("runs named compensating callbacks once and rejects duplicate cleanup names", async () => {
    const cleanup = vi.fn();
    const execution = new AgentMainExecution(() => ({ cleanup }));
    await execution.execute("api.registerCleanup('test', api.cleanup)");
    await expect(execution.execute("api.registerCleanup('test', api.cleanup)")).rejects.toMatchObject({ code: "invalid_cleanup" });
    await execution.cleanup(); await execution.cleanup();
    expect(cleanup).toHaveBeenCalledTimes(1);
  });
  it("bounds waiting for a cleanup that never resolves", async () => {
    vi.useFakeTimers();
    try {
      const execution = new AgentMainExecution(() => ({}));
      await execution.execute("api.registerCleanup('pending', () => new Promise(() => {}))");
      const pending = execution.cleanup();
      await vi.advanceTimersByTimeAsync(1500);
      await pending;
    } finally { vi.useRealTimers(); }
  });
});

describe("main execution outstanding bounds", () => {
  it("keeps slots after response deadlines and cleanup until actual code settles", async () => {
    const releases: (() => void)[] = [];
    const execution = new AgentMainExecution(() => ({wait:()=>new Promise<void>(resolve=>releases.push(resolve))}));
    const pending = Array.from({length:4},()=>execution.execute("await api.wait(); return 1"));
    // A response deadline only stops the caller waiting, as an HTTP timeout does.
    await Promise.race([pending[0],Promise.resolve("deadline")]);
    await execution.cleanup();
    await expect(execution.execute("return 2")).rejects.toMatchObject({code:"execution_limit",status:429});
    releases.shift()!();await pending[0];
    await expect(execution.execute("return 2")).resolves.toBe(2);
    releases.forEach(resolve=>resolve());await Promise.all(pending);
  });
});


describe("Agent configuration document trust", () => {
  const root = "/Applications/FoveaCam.app/Contents/Resources/app.asar/.dist/renderer";
  const entries = ["windows/mirror-link.html", "windows/welcome.html", "windows/profiler.html"];
  it("accepts catalog entries in the packaged windows subdirectory with window state", () => {
    for (const entry of entries) expect(isTrustedAgentURL(`file://${root}/${entry}?win=mirror-link-2#panel`, root, entries)).toBe(true);
  });
  it("rejects unrelated local documents, sibling builds, traversal and network origins", () => {
    for (const url of [
      `file://${root}/windows/unregistered.html`,
      `file://${root}/other/mirror-link.html`,
      `file://${root}-other/windows/mirror-link.html`,
      `file://${root}/windows/../../mirror-link.html`,
      "https://example.com/windows/mirror-link.html",
      `file://remotehost${root}/windows/mirror-link.html`,
    ]) expect(isTrustedAgentURL(url, root, entries)).toBe(false);
  });
  it("requires both the configured dev origin and a catalog entry document", () => {
    expect(isTrustedAgentURL("http://localhost:5173/windows/mirror-link.html?win=2", root, entries, "http://localhost:5173/")).toBe(true);
    expect(isTrustedAgentURL("http://localhost:5174/windows/mirror-link.html", root, entries, "http://localhost:5173/")).toBe(false);
    expect(isTrustedAgentURL("http://localhost:5173/uploaded.html", root, entries, "http://localhost:5173/")).toBe(false);
    expect(isTrustedAgentURL("http://attacker@localhost:5173/windows/mirror-link.html", root, entries, "http://localhost:5173/")).toBe(false);
  });
});
