import { describe, expect, it, vi } from "vitest";
import { respondAgentRequest, MAX_AGENT_TRANSPORT_RESULT } from "../orchestrator/agent-transport";
import { AgentRuntime } from "../orchestrator/agent-runtime";
import { Hub } from "../orchestrator/runtime";

describe("agent result transport",()=>{
  it("returns a structured error for an uncloneable trusted execution result",async()=>{
    const runtime=new AgentRuntime(new Hub());const post=vi.fn();
    await respondAgentRequest(op=>runtime.request(op),post,42,{kind:"execute",code:"return () => 7"});
    expect(post).toHaveBeenCalledExactlyOnceWith({type:"agent:result",id:42,ok:false,error:{code:"result_not_cloneable",message:expect.any(String),status:422}});
    runtime.dispose();
  });
  it("bounds result transport size before posting",async()=>{
    const post=vi.fn();await respondAgentRequest(async()=>new Uint8Array(MAX_AGENT_TRANSPORT_RESULT+1),post,1,{kind:"sessions"});
    expect(post.mock.calls[0][0]).toMatchObject({ok:false,error:{code:"result_too_large",status:413}});
  });
  it("catches actual postMessage cloning errors and handles a vanished parent",async()=>{
    const post=vi.fn().mockImplementationOnce(()=>{throw new Error("clone failed");});
    await respondAgentRequest(async()=>42,post,2,{kind:"execute",code:"return 42"});
    expect(post.mock.calls[1][0]).toMatchObject({id:2,ok:false,error:{code:"result_transport_failed"}});
    await expect(respondAgentRequest(async()=>42,()=>{throw new Error("parent exited");},2,{kind:"sessions"})).resolves.toBeUndefined();
  });
});
