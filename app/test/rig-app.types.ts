// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// Compiled by the type gate, never run: what an app without files may not give, and what a patch may name.

import { cmd, defineContract } from "@lib/orchestrator/protocol";
import type { PatchSet } from "@lib/orchestrator/state-patch";
import { defineRigApp } from "@orchestrator/rig-app";

const contract = defineContract({
  state: { size: 1, gains: { kp: 1, last: null as { at: number } | null }, list: [1] },
  telemetry: {}, frames: [] as const,
  commands: { count: cmd<void, number>() },
});
const visit = { commands: { count: async () => 1 } };

export const bare = defineRigApp("bare", contract, { files: null, open: () => visit });
export const noted = defineRigApp("noted", contract, {
  files: null,
  // @ts-expect-error - no capture command would take the shot
  open: () => ({ ...visit, shot: () => null }),
});

type Patch = PatchSet<typeof contract.state>;
export const single: Patch = { size: 2, "gains.kp": 2, "gains.last": null, list: [] };
// @ts-expect-error - an object with fields is patched by them
export const whole: Patch = { gains: { kp: 1, last: null } };
// @ts-expect-error - no such field
export const unknown: Patch = { "gains.kq": 1 };
// @ts-expect-error - of another type
export const mistyped: Patch = { "gains.kp": "1" };
