import { describe, expect, it } from "vitest";
import { primaryAction, secondaryAction, type SlotInputs } from "@modules/calibrate-dynamics/primary-slot";

type Records = SlotInputs["records"];
const none = { slot: null, canSave: false, blocker: null } as unknown as Records;
const ready = { slot: "save", canSave: true, blocker: null } as unknown as Records;
const open = { slot: "save", canSave: false, blocker: { decide: true } } as unknown as Records;
const stand = { slot: "stand", canSave: false, blocker: null } as unknown as Records;
const action = (inputs: Partial<SlotInputs>) =>
  primaryAction({ running: true, cutUnarmed: false, step: "scan", state: "passed", busy: false, stale: false, records: none, ...inputs });

describe("the primary slot of Mirror Dynamics", () => {
  it("is Retry after a failure of any step, and Next while it runs again", () => {
    for (const step of ["aim", "pattern", "verify"] as const) expect(action({ step, state: "failed" })).toBe("retry");
    expect(action({ state: "failed", busy: true })).toBe("next");
    expect(action({})).toBe("next");
  });

  it("is Save or Done at Verify, and Retry when Verify flew other choices", () => {
    expect(action({ step: "verify", records: ready })).toBe("save");
    expect(action({ step: "verify", records: stand })).toBe("done");
    expect(action({ step: "verify", state: "pending", stale: true, records: { ...ready, canSave: false } })).toBe("retry");
    expect(action({ step: "verify", state: "pending", stale: true, records: open })).toBe("save");
  });

  it("is Save before Start or Re-arm while a run that ended left records to write", () => {
    const ended = { running: false, step: null, state: null };
    expect(action({ ...ended, records: ready })).toBe("save");
    expect(secondaryAction({ running: false, cutUnarmed: false, records: ready })).toBe("start");
    expect(secondaryAction({ running: false, cutUnarmed: true, records: ready })).toBe("rearm");
    expect(action(ended)).toBe("start");
    expect(action({ ...ended, cutUnarmed: true })).toBe("rearm");
    expect(secondaryAction({ running: false, cutUnarmed: false, records: none })).toBeNull();
  });
});
