// What the calibration run's window says in each of its states.

import { describe, expect, it } from "vitest";
import { motionOf, STATES } from "@modules/calibrate-rig/preview/states";
import { LINK_LOST, statusView, WAITING_LINK, type MotionStatus } from "@lib/motion-status";
import { NO_RUN } from "@modules/calibrate-rig/contract";
import { changeRows, checkOf, chips, doing, fitOf, PINNED_AT, pinnedOf, platformOf, quantityRows, savedOf, saveMark, saveOf, startBlock, startNext, steps, undoOf } from "@modules/calibrate-rig/view";

const known = (name: string) => ({ ...STATES[name]!, motion_status: motionOf(STATES[name]!) });
const said = (name: string) => {
  const s = known(name), { state, label, code } = doing(s, s.canvas.canvas, s.refused);
  return [state, label, code];
};
const save = (name: string) => saveOf(known(name)), blocked = (name: string) => startBlock(STATES[name]!.blocked, STATES[name]!.canvas.canvas)?.code ?? null;

describe("the calibration run's window", () => {
  it("names a lost link, and then what waits since", () => {
    const at = (status: MotionStatus) => { const s = { ...known("Halted, output on again"), motion_status: statusView(status) }; return doing(s, s.canvas.canvas, s.refused); };
    expect(at({ kind: "halted", detail: LINK_LOST })).toMatchObject({ label: "Connect the controller", title: "Connect the controller, then Continue takes the same step again" });
    expect(at({ kind: "waiting", detail: WAITING_LINK })).toMatchObject({ state: "decide", label: "Continue", title: "Waiting since the controller disconnected · Continue takes the same step again" });
    expect(at({ kind: "waiting" }).title).toBe("The mirror output went off and is on again: Continue takes the same step again");
  });

  it.each([
    ["Idle, no display", ["decide", "Connect a display", "no_display"]],
    ["Idle, no viewer", ["fault", "Open TeleCanvas on the display", "no_viewer"]],
    ["Idle, display hidden", ["fault", "Show the TeleCanvas page", "not_presented"]],
    ["Idle, display covered", ["fault", "Uncover the display", "display_covered"]],
    ["Idle, display scaled", ["warning", "Check display, then Start", "display_scaled"]],
    ["Idle, platform not homed", ["fault", "Fix the platform", "unavailable"]],
    ["Ready", ["decide", "", ""]],
    ["Capturing", ["pending", "Keep still", ""]],
    ["Waiting, move the display", ["decide", "Move display to ≈3 m", ""]],
    ["Waiting, turn the display", ["decide", "Turn display upside down", ""]],
    ["Waiting, placement failed", ["warning", "Repeat placement", "no_corner_marker"]],
    ["Halted", ["fault", "Switch mirror output on", "halted"]],
    ["Halted, output on again", ["decide", "Continue", ""]],
    ["Display covered", ["fault", "Uncover the display", "display_covered"]],
    ["Ended early, platform fault", ["fault", "Ended: fix the platform", "motor_stalled"]],
    ["Waiting, platform taken", ["warning", "Let the platform go", "superseded"]],
    ["Ended early, another platform", ["fault", "Ended: start again", "platform_changed"]],
    ["Solving", ["pending", "Solving", ""]],
    ["Result, held", ["warning", "Held 4 · Start again", "not_pinned"]],
    ["Result, all pinned", ["decide", "Check, then Apply", ""]],
    ["Result, worse than saved", ["warning", "Not better · Start again", "worse_than_saved"]],
    ["Saved", ["ok", "Saved", ""]],
    ["Saved, controller pending", ["warning", "Switch mirror output off", "pending"]],
    ["Saved, controller refused", ["warning", "Press Resend", "store_refused"]],
    ["Reverted", ["ok", "Reverted", ""]],
    ["Reverted, controller pending", ["warning", "Switch mirror output off", "pending"]],
    ["Reverted, controller refused", ["warning", "Press Resend", "store_refused"]],
    ["Restarted after a save", ["decide", "", ""]],
    ["Restarted, controller pending", ["warning", "Switch mirror output off", "pending"]],
    ["Restarted, controller refused", ["warning", "Press Resend", "store_refused"]],
    ["Restarted, no controller", ["warning", "Connect the controller", "no_controller"]],
    ["Revert withdrawn", ["idle", "Changed since this save", "changed_since"]],
    ["Result, diverged", ["fault", "Diverged · Start again", "solve_diverged"]],
    ["Result, unjudged", ["warning", "Unjudged · Start near 3 m", "not_judged"]],
    ["Already applied", ["ok", "Already saved", "already_applied"]],
    ["Continue refused", ["fault", "Refused · Move display to ≈3 m", "timeout"]],
    ["Waiting, tilt the display", ["decide", "Move to ≈1.5 m and tilt", ""]],
    ["Waiting, display covered", ["fault", "Uncover the display", "display_covered"]],
    ["Result, held, display covered", ["warning", "Held 4 · Uncover the display", "not_pinned"]],
    ["Saved, newer on the controller", ["warning", "Resend replaces a newer set", "newer_on_controller"]],
    ["Apply refused", ["warning", "New baseline · Start again", "baseline_changed"]],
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

  it.each([
    ["Capturing", "ok", "2e8a:000a/PTZ", ""],
    ["Capturing, datum changed", "warning", "2e8a:000a/PTZ", "datum_changed"],
    ["Capturing, platform unidentified", "ok", "PTZ stage", "unidentified"],
    ["Capturing, snap unsupported", "ok", "PTZ stage", "snap_unsupported"],
    ["Result, datum changed", "warning", "2e8a:000a/PTZ", "datum_changed"],
  ])("names the platform of %s", (name, state, label, code) => {
    const { platform, run } = STATES[name]!;
    expect(platformOf(platform, run)).toMatchObject({ state, label, code });
    for (const note of run.platformNotes) expect(platformOf(platform, run).title).toContain(`${note}: `);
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
    expect(save("Result, held").block).toBe(STATES["Result, held"]!.apply!.fault!.message);
    for (const name of apply!.held) expect(saveMark(known("Result, held"))!.title).toContain(name);
    expect(save("Ready").block).toBe("Nothing measured yet");
    expect(save("Result, worse than saved").block).toBe(STATES["Result, worse than saved"]!.apply!.fault!.message);
  });

  it("says before the press what Apply writes and what it resets", () => {
    const { block, title } = save("Result, all pinned");
    expect(block).toBeNull();
    for (const part of ["wide lens", "left and right steering", "baseline 208.1 mm", "roll included", "Mirror Dynamics: stale", "computed"]) expect(title).toContain(part);
    expect(save("Result, baseline kept").title).toContain("200.0 mm, unchanged");
    expect(changeRows(STATES["Result, all pinned"]!.apply).filter(r => r.use === "writes")).toHaveLength(12);
  });

  it("asks for one press at a time, the one the prompt names", () => {
    const primary = (name: string) => { const { action, primary, block } = save(name); return primary && !block ? action : null; };
    expect(["Result, all pinned", "Saved", "Reverted", "Reverted, controller pending", "Restarted, controller pending"].map(primary)).toEqual(["apply", null, null, null, null]);
    for (const name of ["Saved, controller refused", "Reverted, controller refused", "Restarted, controller refused"]) expect(primary(name)).toBe("resend");
    expect(save("Saved, newer on the controller")).toMatchObject({ action: "resend", block: null, primary: false });
    expect(save("Restarted, no controller")).toMatchObject({ action: "resend", block: expect.stringMatching(/controller/i) });
    // A result solved after a revert waits for Apply like any other.
    const { apply, ...rest } = known("Reverted");
    expect(saveOf({ ...rest, apply: { ...apply!, reverted: false } }).primary).toBe(true);
  });

  it("asks for Start wherever the prompt names it, over a result that cannot be saved too", () => {
    const apply = {} as Parameters<typeof startNext>[1];
    expect(startNext({ label: "" }, null, false)).toBe(true);
    for (const label of ["Not better · Start again", "Unjudged · Start near 3 m", "Ended: start again"]) expect(startNext({ label }, apply, true)).toBe(true);
    for (const label of ["Check, then Apply", "Saved"]) expect(startNext({ label }, apply, false)).toBe(false);
    expect(startNext({ label: "Saved" }, null, true)).toBe(false);
  });

  it("offers Revert while the run is what is stored, else says why not", () => {
    const undo = (name: string) => undoOf(known(name)).block;
    expect(["Saved", "Saved, controller pending", "Restarted after a save"].map(undo)).toEqual([null, null, null]);
    expect(undo("Revert withdrawn")).toBe("Calibrated or edited since: wide lens, baseline.");
    expect([undo("Ready"), undo("Reverted")]).toEqual(["No run was saved", "Already reverted."]);
    for (const name of ["Saved", "Restarted after a save"]) expect(changeRows(STATES[name]!.apply, STATES[name]!.saved).at(-1)).toMatchObject({ to: "stale", state: "warning" });
  });

  it("checks nothing off once the calibration was changed after the save", () => {
    const { apply, saved } = STATES["Revert withdrawn"]!;
    expect(changeRows(apply, saved).filter(r => r.state === "ok")).toEqual([]);
    expect(saveMark(known("Revert withdrawn"))).toMatchObject({ state: "idle", label: "Changed" });
  });

  it("names the run in force before anything is started, and what became of it", () => {
    const at = (name: string) => savedOf(STATES[name]!.saved);
    expect(at("Ready")).toMatchObject({ text: "—", state: "idle" });
    expect(at("Restarted after a save")).toMatchObject({ text: expect.stringMatching(/^\d{4}-\d\d-\d\d$/), state: "ok" });
    expect(at("Reverted")).toMatchObject({ text: expect.stringMatching(/ reverted$/), state: "idle" });
  });

  it("shows what the saved and the new calibration miss by, and marks a kept value", () => {
    const rows = (name: string) => new Map(changeRows(STATES[name]!.apply).map(r => [r.name, r]));
    expect(rows("Result, all pinned").get("L.pointing")).toMatchObject({ from: "1.84", to: "0.06", unit: "mrad", state: "ok" });
    expect(save("Result, all pinned").title).toContain("L 1.84 → 0.06 · R 2.31 → 0.07");
    expect(rows("Result, worse than saved").get("L.pointing")).toMatchObject({ state: "warning" });
    expect(["Result, diverged", "Result, slightly worse"].map(name => rows(name).get("L.pointing")!.state)).toEqual(["warning", "warning"]);
    expect(save("Result, slightly worse").primary).toBe(true);
    expect(rows("Result, unjudged").get("R.pointing")).toMatchObject({ to: "—", state: "warning" });
    expect(rows("Result, baseline kept").get("baseline")).toMatchObject({ from: "200.0", to: "200.0", use: "same" });
    const column = quantityRows(STATES["Result, baseline kept"]!.run, "C").find(r => r.name === "baseline")!;
    expect(column.value).toBe("200.0");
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
