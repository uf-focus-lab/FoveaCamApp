// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// A session of no app, for the units of the runtime itself: values that can be patched and claimed, and one command.

import { cmd, defineContract } from "@lib/orchestrator/protocol";
import type { AgentContractMetadata } from "@lib/agent/types";
import { ServerSession } from "@orchestrator/runtime";

const contract = defineContract({
  state: {
    gains: { kp: 0.5, ki: 0, kd: 0 },
    tile: { w: 512, h: 512 },
    tracker_type: "hybrid" as "hybrid" | "kcf",
    serials: {} as { L?: string },
    undistort: { L: null as string | null },
  },
  claimable: ["gains", "tile"],
  telemetry: {},
  frames: [] as const,
  commands: { arm: cmd<{ eye: "L" | "R" }, void>() },
});

const numbers = (...keys: string[]) => ({
  type: "object", properties: Object.fromEntries(keys.map((key) => [key, { type: "number" }])), required: keys, additionalProperties: false,
});
const writable = (schema: object) => ({ schema, writable: true, description: "" }) as AgentContractMetadata["state"][string];
const METADATA: AgentContractMetadata = {
  session: "sample",
  source: import.meta.url,
  state: { gains: writable(numbers("kp", "ki", "kd")), tile: writable(numbers("w", "h")), tracker_type: writable({ type: "string", enum: ["hybrid", "kcf"] }) },
  telemetry: {},
  commands: { arm: { argument: { type: "object", properties: { eye: { type: "string", enum: ["L", "R"] } }, required: ["eye"], additionalProperties: false }, result: { type: "null" }, description: "", activation: "" } },
};

export class SampleSession extends ServerSession<typeof contract> {
  constructor() { super("sample", contract); }
  override get metadata() { return METADATA; }
}
