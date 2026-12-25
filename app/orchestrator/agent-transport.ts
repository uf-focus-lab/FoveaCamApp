import { serialize } from "node:v8";
import { AgentError, type AgentOperation } from "../lib/agent/types.js";
import type { AgentResultMessage } from "../lib/orchestrator/instance-messages.js";

export const MAX_AGENT_TRANSPORT_RESULT = 2 * 1024 * 1024;
/** Always settle the RPC with a clone-safe envelope, including transport failures.
 * This is a bound on serialized successful results, not cancellation of code. */
export async function respondAgentRequest(
  request: (operation: AgentOperation) => Promise<unknown>,
  post: (message: AgentResultMessage) => void,
  id: number,
  operation: AgentOperation,
): Promise<void> {
  try {
    const value = await request(operation);
    let size: number;
    try { size = serialize(value).byteLength; }
    catch { throw new AgentError("result_not_cloneable", "Operation returned a value that cannot cross the process boundary", 422); }
    if (size > MAX_AGENT_TRANSPORT_RESULT) throw new AgentError("result_too_large", "Serialized operation result exceeds 2 MiB", 413);
    try { post({ type: "agent:result", id, ok: true, value }); }
    catch { throw new AgentError("result_transport_failed", "Operation result could not be delivered across the process boundary", 422); }
  } catch (error) {
    const e = error as { code?: string; message?: string; status?: number } | null;
    const envelope: AgentResultMessage = { type: "agent:result", id, ok: false, error: {
      code: typeof e?.code === "string" ? e.code.slice(0, 128) : "operation_failed",
      message: String(e?.message ?? error).slice(0, 4096),
      status: typeof e?.status === "number" ? e.status : 422,
    } };
    try { post(envelope); } catch { /* Parent exited or transport is gone; no unhandled rejection. */ }
  }
}
