// What the calibration run's window says in each of its states.

import { describe, expect, it } from "vitest";
import { motionOf, STATES } from "@modules/calibrate-rig/preview/states";
import { applyBlock, applyTitle, changeRows, chips, displayFault, doing, PINNED_AT, pinnedOf, platformOf, quantityRows, steps } from "@modules/calibrate-rig/view";

const said = (name: string) => {
  const s = STATES[name]!, { state, label, code } = doing({ ...s, motion_status: motionOf(s) }, displayFault(s.canvas.canvas), s.refused);
  return [state, label, code];
};

describe("the calibration run's window", () => {
  it.each([
    ["Idle, no display", ["decide", "Connect a display", "no_display"]],
    ["Idle, platform not homed", ["fault", "Ready the platform", "unavailable"]],
    ["Ready", ["decide", "Start", ""]],
    ["Capturing", ["pending", "Keep still", ""]],
    ["Waiting for the operator", ["decide", "Turn display upside down", ""]],
    ["Halted", ["fault", "Switch mirror output on", "halted"]],
    ["Display covered", ["fault", "Uncover the display", "display_covered"]],
    ["Platform fault ended", ["fault", "Ended early", "motor_stalled"]],
    ["Solving", ["pending", "Solving", ""]],
    ["Result, mixed", ["decide", "Check, then Apply", ""]],
    ["Nothing pinned", ["warning", "Nothing to save", "nothing_pinned"]],
    ["Applied, controller pending", ["ok", "Saved, controller pending", ""]],
  ])("%s: the next thing to do", (name, now) => expect(said(name)).toEqual(now));

  it("names a run without a platform", () => {
    const { platform, run } = STATES["Capturing without a platform"]!;
    expect(platformOf(platform, run)).toMatchObject({ state: "idle", label: "no platform" });
  });

  it("keeps every quantity and every saved number in its row, measured or not", () => {
    for (const { run, apply } of Object.values(STATES)) {
      for (const role of ["L", "C", "R"] as const) expect(quantityRows(run, role)).toHaveLength(14);
      expect(changeRows(apply)).toHaveLength(16);
    }
  });

  it("fills a bar past its mark exactly when the quantity is pinned", () => {
    for (const { run } of Object.values(STATES)) for (const role of ["L", "C", "R"] as const) for (const row of quantityRows(run, role))
      if (row.quality !== null) expect(row.quality >= PINNED_AT - 1e-9).toBe(row.verdict === "pinned");
    expect(pinnedOf(quantityRows(STATES["Result, all pinned"]!.run, "L"))).toBe("14/14");
  });

  it("marks what Apply saves, and names what keeps the rest", () => {
    const { run, apply } = STATES["Result, mixed"]!;
    expect(changeRows(apply).filter(row => row.writes).map(row => row.name)).toEqual(["baseline"]);
    expect(applyBlock(run, apply)).toBeNull();
    for (const name of apply!.held) expect(applyTitle(apply)).toContain(name);
    expect(applyBlock(STATES.Ready!.run, null)).toBe("Nothing measured yet");
    expect(applyBlock(STATES["Nothing pinned"]!.run, STATES["Nothing pinned"]!.apply)).toMatch(/known well enough/);
  });

  it("gives fault codes verbatim, what ended the run first", () => {
    expect(chips(STATES["Platform fault ended"]!.run).map(({ code, count, state }) => [code, count, state]))
      .toEqual([["motor_stalled", null, "fault"], ["single_depth", null, "warning"], ["too_few_dots", 4, "warning"]]);
  });

  it("fills the placement in progress and marks the one that waits", () => {
    expect(steps(STATES.Capturing!.run).map(s => s.state)).toEqual(["done", "now", "todo"]);
    expect(steps(STATES["Waiting for the operator"]!.run).map(s => s.state)).toEqual(["done", "wait", "todo"]);
  });
});
