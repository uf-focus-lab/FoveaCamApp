// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// Compiled by the type gate, never run: what a visit must and may not serve, and what a patch may name.

import { cmd, defineContract } from "@lib/orchestrator/protocol";
import type { PatchSet } from "@lib/orchestrator/state-patch";
import { defineRigApp } from "@orchestrator/rig-app";

const contract = defineContract({
  state: { size: 1, gains: { kp: 1, last: null as { at: number } | null }, list: [1] },
  telemetry: {}, frames: [] as const,
  commands: { count: cmd<void, number>() },
});
const visit = { commands: { count: async () => 1 } };

export const bare = defineRigApp("bare", contract, { open: () => visit });
export const closed = defineRigApp("closed", contract, { open: () => null });
// @ts-expect-error - a command nobody serves
export const silent = defineRigApp("silent", contract, { open: () => ({ commands: {} }) });
// @ts-expect-error - the cameras may be missing
export const blind = defineRigApp("blind", contract, { open: async (rig) => ((await rig.cameras()).leases, visit) });

const captures = defineContract({
  state: {}, telemetry: {}, frames: [] as const,
  commands: { count: cmd<void, number>(), captureShot: cmd<{ tag?: number }>() },
});
export const kits = defineRigApp("kits", captures, { open: () => visit });
export const own = defineRigApp("own", captures, { open: () => ({ commands: { ...visit.commands, captureShot: async () => {} } }) });

type Patch = PatchSet<typeof contract.state>;
export const single: Patch = { size: 2, "gains.kp": 2, "gains.last": null, list: [] };
// @ts-expect-error - an object with fields is patched by them
export const whole: Patch = { gains: { kp: 1, last: null } };
// @ts-expect-error - no such field
export const unknown: Patch = { "gains.kq": 1 };
// @ts-expect-error - of another type
export const mistyped: Patch = { "gains.kp": "1" };
