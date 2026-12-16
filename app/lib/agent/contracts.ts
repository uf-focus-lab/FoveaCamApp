import { createRequire } from "node:module";
import type { AgentContractMetadata } from "./types";

export function agentContracts(): Record<string, AgentContractMetadata> {
  return createRequire(import.meta.url)("./agent-contracts.json");
}
