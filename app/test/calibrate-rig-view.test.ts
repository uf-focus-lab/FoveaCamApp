// What the calibration run's window says in each of its states.

import { describe, expect, it } from "vitest";
import { motionOf, STATES } from "@modules/calibrate-rig/preview/states";
import { NO_RUN } from "@modules/calibrate-rig/contract";
import { changeRows, checkOf, chips, doing, fitOf, PINNED_AT, pinnedOf, platformOf, quantityRows, saveMark, saveOf, startBlock, steps } from "@modules/calibrate-rig/view";

const known = (name: string) => ({ ...STATES[name]!, motion_status: motionOf(STATES[name]!) });
const said = (name: string) => {
  const s = known(name), { state, label, code } = doing(s, s.canvas.canvas, s.refused);
  return [state, label, code];
};
const save = (name: string) => saveOf(known(name)), blocked = (name: string) => startBlock(STATES[name]!.blocked, STATES[name]!.canvas.canvas)?.code ?? null;

describe("the calibration run's window", () => {
  it.each([
    ["Idle, no display", ["decide", "Connect a display", "no_display"]],
    ["Idle, no viewer", ["fault", "Open TeleCanvas on the display", "no_viewer"]],
    ["Idle, display hidden", ["fault", "Show the TeleCanvas page", "not_presented"]],
    ["Idle, display covered", ["fault", "Uncover the display", "display_covered"]],
    ["Idle, display scaled", ["warning", "Check display, then Start", "display_scaled"]],
    ["Idle, platform not homed", ["fault", "Ready the platform", "unavailable"]],
    ["Ready", ["decide", "Start", ""]],
    ["Capturing", ["pending", "Keep still", ""]],
    ["Waiting, move the display", ["decide", "Move display to ≈3 m", ""]],
    ["Waiting, turn the display", ["decide", "Turn display upside down", ""]],
    ["Waiting, placement failed", ["warning", "Repeat placement", "no_corner_marker"]],
    ["Halted", ["fault", "Switch mirror output on", "halted"]],
    ["Display covered", ["fault", "Uncover the display", "display_covered"]],
    ["Ended early, platform fault", ["fault", "Ended: ready the platform", "motor_stalled"]],
    ["Solving", ["pending", "Solving", ""]],
    ["Result, held", ["warning", "Held: 4", "not_pinned"]],
    ["Result, all pinned", ["decide", "Check, then Apply", ""]],
    ["Result, worse than saved", ["warning", "Not better: Start again", "worse_than_saved"]],
    ["Saved", ["ok", "Saved", ""]],
    ["Saved, controller pending", ["warning", "Switch mirror output off", "pending"]],
    ["Saved, controller refused", ["warning", "Press Apply again", "local"]],
    ["Apply refused", ["fault", "Refused", "baseline_changed"]],
  ])("%s: the next thing to do", (name, now) => expect(said(name)).toEqual(now));

  it("offers Start only where it can work", () => {
    expect(["Idle, no display", "Idle, no viewer", "Idle, display hidden", "Idle, display covered"].map(blocked)).toEqual(["no_display", "no_viewer", "not_presented", "display_covered"]);
    expect(["Idle, display scaled", "Ready"].map(blocked)).toEqual([null, null]);
  });

  it("asks for the distance that is missing", () => {
    const s = known("Waiting, move the display"), at = (mm: number) => doing({ ...s, run: { ...s.run, preview: { residual: 1, quantities: [{ name: "target0.distance", value: mm, sigma: 20, tolerance: 1, verdict: "unobservable" }] } } }, s.canvas.canvas, null).label;
    expect([at(1540), at(3060)]).toEqual(["Move display to ≈3 m", "Move display to ≈1.5 m"]);
  });

  it("names a run without a platform", () => {
    const { platform, run } = STATES["Capturing without a platform"]!;
    expect(platformOf(platform, run)).toMatchObject({ state: "idle", label: "no platform" });
  });

  it("keeps every quantity and every saved number in its row, measured or not", () => {
    for (const { run, apply } of Object.values(STATES)) {
      for (const role of ["L", "C", "R"] as const) expect(quantityRows(run, role)).toHaveLength(15);
      expect(changeRows(apply)).toHaveLength(15);
    }
  });

  it("fills a bar past its mark exactly when the quantity is pinned", () => {
    for (const { run } of Object.values(STATES)) for (const role of ["L", "C", "R"] as const) for (const row of quantityRows(run, role))
      if (row.quality !== null) expect(row.quality >= PINNED_AT - 1e-9).toBe(row.verdict === "pinned");
    expect(pinnedOf(quantityRows(STATES["Result, all pinned"]!.run, "L"))).toBe("14/14");
  });

  it("shows a quantity with a nominal value by how far it is from it", () => {
    const { run } = STATES["Result, all pinned"]!, fold = (eye: "L" | "R") => Number(quantityRows(run, eye).find(r => r.label === "fold")!.value.replace("−", "-"));
    expect([Math.abs(fold("L")), Math.abs(fold("R"))].every(mrad => mrad < 30)).toBe(true);
  });

  it("holds the whole set back for one quantity, and marks which", () => {
    const { run, apply } = STATES["Result, held"]!;
    expect((["L", "C", "R"] as const).flatMap(role => quantityRows(run, role, apply).filter(r => r.held).map(r => r.name)).sort()).toEqual([...apply!.held].sort());
    expect(changeRows(apply).filter(row => row.use === "writes")).toEqual([]);
    expect(save("Result, held").block).toMatch(/^not_pinned/);
    for (const name of apply!.held) expect(saveMark(known("Result, held"))!.title).toContain(name);
    expect(save("Ready").block).toBe("Nothing measured yet");
    expect(save("Result, worse than saved").block).toMatch(/^worse_than_saved/);
  });

  it("says before the press what Apply writes and what it resets", () => {
    const { block, title } = save("Result, all pinned");
    expect(block).toBeNull();
    for (const part of ["wide lens", "left and right steering", "baseline 208.2 mm", "roll included", "Mirror Dynamics: stale", "computed"]) expect(title).toContain(part);
    expect(save("Result, baseline kept").title).toContain("200.0 mm, unchanged");
    expect(changeRows(STATES["Result, all pinned"]!.apply).filter(r => r.use === "writes")).toHaveLength(12);
  });

  it("turns Apply into Revert, but not while the controller still needs the result", () => {
    expect(["Saved", "Saved, controller pending", "Restarted after a save"].map(name => [save(name).action, save(name).block])).toEqual(Array(3).fill(["revert", null]));
    expect(["Saved, controller refused", "Reverted", "Solving"].map(name => save(name).action)).toEqual(["apply", "apply", "apply"]);
    for (const name of ["Saved", "Restarted after a save"]) expect(changeRows(STATES[name]!.apply, STATES[name]!.saved).at(-1)).toMatchObject({ to: "stale", state: "warning" });
  });

  it("warns of a fit or a check beyond its limit", () => {
    expect([fitOf(NO_RUN).state, checkOf(NO_RUN).state]).toEqual(["idle", "idle"]);
    expect([fitOf(STATES["Result, held"]!.run).state, checkOf(STATES["Result, worse than saved"]!.run).state]).toEqual(["warning", "warning"]);
    expect([fitOf(STATES.Saved!.run).state, checkOf(STATES.Saved!.run).state]).toEqual(["ok", "ok"]);
  });

  it("gives fault codes verbatim, what ended the run first", () => {
    expect(chips(STATES["Ended early, platform fault"]!.run).map(({ code, count, state }) => [code, count, state]))
      .toEqual([["motor_stalled", null, "fault"], ["single_depth", null, "warning"], ["too_few_dots", 4, "warning"]]);
  });

  it("fills the placement in progress and marks the one that waits", () => {
    expect(steps(STATES.Capturing!.run).map(s => s.state)).toEqual(["done", "now", "todo"]);
    expect(steps(STATES["Waiting, move the display"]!.run).map(s => s.state)).toEqual(["done", "wait", "todo"]);
    expect(steps(STATES["Waiting, placement failed"]!.run).map(s => s.state)).toEqual(["done", "failed", "todo"]);
    expect(steps(STATES.Solving!.run)).toEqual(Array(3).fill({ fill: 1, state: "done" }));
  });
});
