/** JSON-schema subset generated from actual TypeScript contract types. */
export type JsonSchema = boolean | { type?: string | string[]; enum?: unknown[]; const?: unknown; anyOf?: JsonSchema[]; properties?: Record<string, JsonSchema>; required?: string[]; additionalProperties?: boolean | JsonSchema; items?: JsonSchema; description?: string; [key: string]: unknown };
export interface AgentContractMetadata {
  source: string;
  signature: string;
  state: Record<string, { schema: JsonSchema; writable: boolean; description: string }>;
  telemetry: Record<string, { schema: JsonSchema; description: string }>;
  commands: Record<string, { argument: JsonSchema; result: JsonSchema; description: string; activation: string }>;
}
export type AgentOperation =
  | { kind: "sessions" }
  | { kind: "snapshot"; session: string }
  | { kind: "patch-state"; session: string; patch: Record<string, unknown>; revision?: number }
  | { kind: "command"; session: string; command: string; argument?: unknown }
  | { kind: "execute"; code: string }
  | { kind: "patch-command"; session: string; command: string; code: string; revision?: number }
  | { kind: "remove-patch"; session: string; command: string; revision?: number }
  | { kind: "patch-hook"; name: string; session: string; code: string; revision?: number }
  | { kind: "remove-hook"; name: string; revision?: number }
  | { kind: "events"; after?: number }
  | { kind: "patches" }
  | { kind: "cleanup" };
export interface AgentStatus { enabled: boolean; host: string | null; port: number | null; lan: boolean; connections: number }
export interface AgentEnableOptions { lan?: boolean; port?: number; allowedOrigins?: string[] }
export interface AgentConnection { url: string; token: string; warning: string }
export interface AgentAdapter {
  apps(): unknown[];
  instances(): unknown[];
  request(instanceId: string, operation: AgentOperation): Promise<unknown>;
  launch?(appId: string): Promise<unknown>;
  execute?(code: string): Promise<unknown>;
  /** Main supplies passive events. Must never activate a session. */
  subscribe?(instanceId: string, listener: (event: unknown) => void): () => void;
}
export class AgentError extends Error {
  constructor(readonly code: string, message: string, readonly status = 400) { super(message); }
}
export const contractSignature = (state: object, commands: object): string => JSON.stringify([Object.keys(state).sort(), Object.keys(commands).sort()]);
