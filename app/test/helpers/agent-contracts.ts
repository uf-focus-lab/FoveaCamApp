import type { AgentContractMetadata } from "@lib/agent/types";
import { generateAgentContracts } from "../../scripts/generate-agent-contracts.mjs";

let contracts: Record<string, AgentContractMetadata> | undefined;
export function agentContracts() {
  return contracts ??= generateAgentContracts();
}
