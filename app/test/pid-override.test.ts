// The override slot and its command. spec: docs/spec/orchestration/controller.md#pid-override

import { expect, it } from "vitest";
import { applyPidOverride, createOverrideSlot } from "@orchestrator/pid-override";
import { pidOverrideState } from "@lib/orchestrator/pid-override-contract";

type Volts = { l: number; r: number };

it("pins a value, moves it, and lets go", () => {
  const slot = createOverrideSlot<Volts>();
  expect(applyPidOverride(slot, { value: { l: 2, r: 3 } })).toEqual({ engaged: true, value: { l: 2, r: 3 } });
  expect(applyPidOverride(slot, { value: { l: 4, r: 5 } })).toEqual({ engaged: true, value: { l: 4, r: 5 } });
  expect(slot.engaged).toBe(true);
  expect(applyPidOverride(slot, { release: true })).toEqual(pidOverrideState());
  expect(slot.value).toBeNull();
});
