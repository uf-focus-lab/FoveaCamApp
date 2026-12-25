// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The override of a control law: a client pins its output, and lets go again.
// spec: docs/spec/orchestration/controller.md#pid-override

import type { PidOverrideCommand, PidOverrideState } from "@lib/orchestrator/pid-override-contract.js";

/**
 * A value a client pins in place of a control law's own output. `engage` moves it
 * while engaged.
 */
export interface OverrideSlot<V> {
  readonly engaged: boolean;
  /** Current override value (null while released). */
  readonly value: V | null;
  /** Engage the override at `v` (or move it there while already engaged). */
  engage(v: V): void;
  /** No-op when not engaged. */
  release(): void;
}

export function createOverrideSlot<V>(): OverrideSlot<V> {
  let held: { value: V } | null = null;
  return {
    get engaged() { return held !== null; },
    get value() { return held?.value ?? null; },
    engage(value) { held = { value }; },
    release() { held = null; },
  };
}

/** Applies a command and returns the state to publish. */
export function applyPidOverride<V>(
  slot: OverrideSlot<V>,
  command: PidOverrideCommand<V>,
): PidOverrideState<V> {
  if ("release" in command && command.release) slot.release();
  else if ("value" in command) slot.engage(command.value);
  return { engaged: slot.engaged, value: slot.value };
}
