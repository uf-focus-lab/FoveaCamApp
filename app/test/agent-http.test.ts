import { afterEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import { EventEmitter, once } from "node:events";
import { AgentHttpServer } from "../electron/agent-http";
import { UtilityHttpServer } from "../electron/utility-http";
import { ConnectorHub } from "../electron/connector-hub";
import { utilityPeerIsLoopback } from "../electron/utility-http-access";
import type { AgentAdapter } from "../lib/agent/types";
const servers: UtilityHttpServer[] = [];
afterEach(async () => { await Promise.all(servers.splice(0).map(s => s.stop())); });
async function setup(lan = false) {
  const calls: unknown[] = [];
  const adapter: AgentAdapter = { apps: () => [{id:"test"}], instances: () => [{id:"immutable-1",phase:"live"}], request: async (id, op) => { calls.push([id,op]); return {ok:true}; } };
  const utility = new UtilityHttpServer(adapter);
  servers.push(utility);
  await utility.listen({ port: 0, lan });
  return { server: utility.agent, utility, calls };
}
async function request(server: AgentHttpServer, path = "/agent/v1", headers: Record<string,string> = {}, body?: string) {
  const connection = server.connection()!; const url = new URL(connection.url);
  return new Promise<{status:number;body:any}>(resolve => {
    const req = http.request({host:"127.0.0.1",port:url.port,path,method:body===undefined?"GET":"POST",headers:{Authorization:`Bearer ${connection.token}`,...headers}}, res => {
      let text="";res.on("data",c=>text+=c);res.on("end",()=>resolve({status:res.statusCode!,body:JSON.parse(text)}));
    }); req.end(body);
  });
}
const trusted = "/agent/v1/execute/main";
describe("trusted local Agent HTTP boundary", () => {
  it("serves contract discovery without launching an app", async () => {
    const { server, calls } = await setup();
    await server.enable();
    const catalog = await request(server);
    const result = await request(server, catalog.body.contracts);
    expect(result.status).toBe(200);
    expect(result.body["calibrate-dynamics"].commands.prepare.argument.type).toBe("object");
    expect(calls).toEqual([]);
  });

  it("is off by default, enables loopback only and rotates private tokens", async () => {
    const {server} = await setup(); expect(server.status().enabled).toBe(false);expect(server.connection()).toBeNull();
    await server.enable(); expect(server.status().host).toBe("127.0.0.1");expect(server.status().lan).toBe(false);
    const token=server.connection()!.token;expect(server.connection()!.url).not.toContain(token);
    await server.disable(); await server.enable();expect(server.connection()!.token).not.toBe(token);
  });
  it("serves reads without a token and guards trusted execution by token, Host and Origin", async () => {
    const {server}=await setup();await server.enable();
    expect((await request(server,"/agent/v1",{Authorization:"",Origin:"https://anywhere.example"})).status).toBe(200);
    for (const path of [trusted, "/agent/v1/instances/immutable-1/request"]) {
      expect((await request(server,path,{Authorization:""})).status).toBe(401);
      expect((await request(server,path,{Host:"attacker.example"})).status).toBe(403);
      expect((await request(server,path,{Origin:"https://attacker.example"})).status).toBe(403);
    }
    expect((await request(server,"/agent/v1?token=bad")).status).toBe(400);
    expect((await request(server)).status).toBe(200);
  });
  it("permits only explicit origins for trusted execution, and explicit LAN mode", async () => {
    const {server}=await setup(true);await server.enable({lan:true,allowedOrigins:["https://trusted.example"]});
    expect(server.status().host).toBe("0.0.0.0");expect(server.status().lan).toBe(true);
    expect((await request(server,trusted,{Origin:"https://trusted.example"})).status).toBe(404);
    expect((await request(server,trusted,{Origin:"null"})).status).toBe(403);
  });
  it("reads discovery passively and rejects stale instances instead of retargeting", async () => {
    const {server,calls}=await setup();await server.enable();
    await request(server,"/agent/v1/apps");await request(server,"/agent/v1/instances");expect(calls).toEqual([]);
    const result=await request(server,"/agent/v1/instances/stale/sessions");expect(result.status).toBe(410);expect(calls).toEqual([]);
  });
  it("bounds JSON bodies and returns actual RPC failures", async () => {
    const {server}=await setup();await server.enable();
    expect((await request(server,"/agent/v1/instances/immutable-1/request",{"Content-Type":"application/json"},"{")).status).toBe(400);
    expect((await request(server,"/agent/v1/instances/immutable-1/request",{"Content-Type":"application/json"},JSON.stringify({kind:"execute",code:"x".repeat(140000)}))).status).toBe(413);
  });
});

describe("SSE backpressure lifecycle", () => {
  it("stops a multi-event batch synchronously after write returns false", async () => {
    vi.useFakeTimers();
    try {
      const adapter: AgentAdapter = { apps: () => [], instances: () => [{id:"one",phase:"live"}], request: async () => ({sequence:3,gap:false,events:[{n:1},{n:2},{n:3}]}) };
      const server = new AgentHttpServer(adapter, () => ({ host: "127.0.0.1", port: 1234, lan: false }), new ConnectorHub());
      const req = new EventEmitter();
      const res = Object.assign(new EventEmitter(), {writeHead:vi.fn(),write:vi.fn().mockReturnValueOnce(true).mockReturnValue(false),end:vi.fn(),destroyed:false,writableEnded:false});
      (server as any).stream("one",req,res);
      await vi.advanceTimersByTimeAsync(500);
      expect(res.write).toHaveBeenCalledTimes(2);expect(res.end).toHaveBeenCalledTimes(1);
      expect(server.status().connections).toBe(0);
      await vi.advanceTimersByTimeAsync(1000);expect(res.write).toHaveBeenCalledTimes(2);
      // The transport can still emit an error during close; it must be handled.
      expect(()=>res.emit("error",new Error("closed"))).not.toThrow();
      expect(res.end).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });
});

describe("the shared listener", () => {
  it("refuses other paths and excess headers", async () => {
    const { server } = await setup();
    await server.enable();
    expect((await request(server, "/telemetry/")).status).toBe(404);
    const padding = Object.fromEntries(Array.from({ length: 32 }, (_, i) => [`X-Header-${i}`, "test"]));
    expect((await request(server, "/agent/v1", padding)).status).toBe(431);
  });

  it("keeps the old address when a new one cannot open, and a move ends trusted execution", async () => {
    const { server, utility } = await setup();
    const first = utility.binding;
    const blocker = http.createServer();
    blocker.listen(0, "127.0.0.1");
    await once(blocker, "listening");
    const { port } = blocker.address() as { port: number };
    await server.enable();
    await expect(utility.listen({ port, lan: false })).rejects.toThrow(/EADDRINUSE/);
    await utility.listen({ port: 0, lan: false });
    expect(utility.binding).toBe(first);
    expect(server.status().enabled).toBe(true);
    await new Promise(resolve => blocker.close(resolve));
    await utility.listen({ port, lan: false });
    expect(utility.binding!.port).toBe(port);
    expect(server.status().enabled).toBe(false);
  });

  it("recognizes loopback by the socket address only", () => {
    const isLoopback = (remoteAddress?: string) => utilityPeerIsLoopback({ socket: { remoteAddress } } as http.IncomingMessage);
    for (const address of ["127.0.0.1", "127.23.1.2", "::1", "::ffff:127.0.0.1"]) expect(isLoopback(address), address).toBe(true);
    for (const address of ["192.168.1.2", "::ffff:192.168.1.2", "2001:db8::1", undefined]) expect(isLoopback(address), address).toBe(false);
  });
});
