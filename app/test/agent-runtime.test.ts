import { describe, expect, it, vi } from "vitest";
import { Hub, ServerSession } from "../orchestrator/runtime";
import { AgentRuntime, LISTENER_IDLE_MS } from "../orchestrator/agent-runtime";
import { cmd, defineContract, Channel } from "../lib/orchestrator/protocol";
import { manualControl } from "../modules/manual-control/contract";
import { validateSchema } from "../lib/agent/schema";
import { createEndpointPair } from "./fake-endpoint";

describe("authoritative passive agent runtime",()=>{
  it("discovers actual typed metadata and acknowledges validated state revisions",async()=>{
    const hub=new Hub();const s=hub.add(new ServerSession("manual-control",manualControl));let activations=0;
    s.onActivate(()=>activations++);const runtime=new AgentRuntime(hub);
    await runtime.request({kind:"sessions"});expect(await runtime.request({kind:"snapshot",session:s.name})).not.toHaveProperty("metadata");expect(activations).toBe(0);
    const result=await runtime.request({kind:"patch-state",session:s.name,patch:{zoom:12},revision:0}) as any;
    expect(result.state.zoom).toBe(12);expect(result.revision).toBe(1);
    await expect(runtime.request({kind:"patch-state",session:s.name,patch:{zoom:"wrong"}})).rejects.toMatchObject({code:"invalid_state"});
    await expect(runtime.request({kind:"patch-state",session:s.name,patch:{bogus:1}})).rejects.toMatchObject({code:"readonly_state"});
    await expect(runtime.request({kind:"patch-state",session:s.name,patch:{zoom:13},revision:0})).rejects.toMatchObject({code:"revision_conflict"});
    expect(activations).toBe(0);runtime.dispose();
  });
  it("dispatches already attached commands dynamically and restores them on cleanup",async()=>{
    const contract=defineContract({state:{},telemetry:{},frames:[],commands:{value:cmd<void,number>()}});
    const hub=new Hub();const s=hub.add(new ServerSession("test",contract));s.command("value",()=>1);
    const [a,b]=createEndpointPair();const client=new Channel(a);const server=new Channel(b);s.attach(server);
    expect(await client.request("cmd:test:value",undefined)).toBe(1);
    const runtime=new AgentRuntime(hub);
    await runtime.request({kind:"patch-command",session:"test",command:"value",code:"return 7",revision:0});
    expect(await client.request("cmd:test:value",undefined)).toBe(7);
    await expect(runtime.request({kind:"remove-patch",session:"test",command:"value",revision:0})).rejects.toMatchObject({code:"revision_conflict"});
    await runtime.cleanup();expect(await client.request("cmd:test:value",undefined)).toBe(1);
    runtime.dispose();client.close();server.close();
  });
  it("returns handler errors and cleans named hooks and explicit callbacks",async()=>{
    const hub=new Hub();const s=hub.add(new ServerSession("manual-control",manualControl));const runtime=new AgentRuntime(hub);
    s.command("steer",()=>{});
    await runtime.request({kind:"patch-command",session:s.name,command:"steer",code:"throw new Error('failure')"});
    await expect(s.invokeCommand("steer",{mode:"pixel",value:{x:1,y:2}})).rejects.toThrow("failure");
    // All sessions expose trusted hook observation without activating hardware.
    await runtime.request({kind:"patch-hook",name:"watch",session:s.name,code:"api.session('manual-control').telemetry({ready:true})"});
    s.setState("zoom",11);await new Promise(resolve=>setTimeout(resolve,0));
    expect((s.agentSnapshot() as any).telemetry.ready).toBe(true);
    await runtime.request({kind:"execute",code:"api.registerCleanup('reset',()=>api.session('manual-control').setState('zoom',9)); return 4"});
    await runtime.cleanup();expect(s.state.zoom).toBe(9);expect(await runtime.request({kind:"patches"})).toMatchObject({hooks:[],commands:[],cleanups:[]});runtime.dispose();
  });
  it("observes sessions only while something reads events",async()=>{
    vi.useFakeTimers();
    try {
      const hub=new Hub();const s=hub.add(new ServerSession("manual-control",manualControl));const runtime=new AgentRuntime(hub);
      const observers=()=>(s as unknown as {agentObservers:Set<unknown>}).agentObservers.size;
      const read=(after?:number)=>runtime.request({kind:"events",after}) as Promise<{sequence:number;gap:boolean;events:unknown[]}>;
      expect(observers()).toBe(0);
      expect(await new AgentRuntime(new Hub()).request({kind:"events",after:0})).toMatchObject({gap:true,events:[]});
      const {sequence}=await read();
      expect(observers()).toBe(1);
      s.setState("zoom",11);
      expect(await read(sequence)).toMatchObject({gap:false,events:[{value:{session:s.name}}]});
      await vi.advanceTimersByTimeAsync(LISTENER_IDLE_MS-1);expect(observers()).toBe(1);
      const last=await read(sequence);
      await vi.advanceTimersByTimeAsync(LISTENER_IDLE_MS);expect(observers()).toBe(0);
      s.setState("zoom",12);
      const resumed=await read(last.sequence);
      expect(resumed).toMatchObject({gap:true,events:[]});
      expect(await read(resumed.sequence)).toMatchObject({gap:false});
      await runtime.cleanup();expect(observers()).toBe(0);
      runtime.dispose();
    } finally { vi.useRealTimers(); }
  });
  it("validates nested types and rejects unsupported input types",()=>{
    expect(validateSchema({type:"object",properties:{value:{type:"number"}},required:["value"],additionalProperties:false},{value:2})).toBeNull();
    expect(validateSchema({type:"number"},Infinity)).not.toBeNull();expect(validateSchema({not:{}},{})).not.toBeNull();
  });
});

describe("orchestrator compensating cleanup",()=>{
  it("starts later cleanup callbacks despite a hung first callback and bounds waiting",async()=>{
    vi.useFakeTimers();
    try {
      const hub=new Hub();const session=hub.add(new ServerSession("manual-control",manualControl));const runtime=new AgentRuntime(hub);
      await runtime.request({kind:"execute",code:"api.registerCleanup('hung',()=>new Promise(()=>{})); api.registerCleanup('next',()=>api.session('manual-control').setState('zoom',17));"});
      const pending=runtime.cleanup();
      await vi.advanceTimersByTimeAsync(1500);
      expect(await pending).toMatchObject({cleaned:true,timedOut:true});expect(session.state.zoom).toBe(17);
      expect(await runtime.request({kind:"patches"})).toMatchObject({cleanups:[]});
      session.setState("zoom",19);await runtime.cleanup();expect(session.state.zoom).toBe(19);runtime.dispose();
    } finally { vi.useRealTimers(); }
  });
});
