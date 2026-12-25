// The self-calibration strip in every state of the preview page: what may be
// pressed, what it says, and that no state changes its layout.

import { statusView } from "@lib/motion-status";
import { describe, expect, it } from "vitest";
import { createSSRApp, h } from "vue";
import { renderToString } from "vue/server-renderer";
import { DRIFT_PARAMETERS } from "@lib/drift-solve";
import { NO_SELF_CALIBRATION, type ResidualArrow } from "@modules/calibrate-drift/contract";
import { SAVED, STATES } from "@modules/calibrate-drift/preview/states";
import SelfCalibrateStrip from "@modules/calibrate-drift/SelfCalibrateStrip.vue";
import { applyBlock, arrowPath, arrowScale, measureBlock, parameterRows, stripStatus } from "@modules/calibrate-drift/self-calibrate-view";

const APPLICABLE = ["Measured", "Measured with a known range", "Poses skipped", "Stopped"];

describe("the self-calibration strip", () => {
  it("offers Apply only for a finished estimate nothing speaks against", () => {
    for (const [name, state] of Object.entries(STATES)) expect(applyBlock(state) === null, name).toBe(APPLICABLE.includes(name));
    expect(applyBlock(STATES["Too large a change"]!)).toContain("tiltL");
  });

  it("shows amber while poses are missing, red when it stops, neither for the operator's own stop", () => {
    const of = (name: string) => stripStatus(STATES[name]!, null).state;
    expect(of("Never run")).toBe("idle");
    expect(of("Running, a pose skipped")).toBe("pending");
    expect(of("Measured")).toBe("ok");
    expect(of("Poses skipped")).toBe("warning");
    for (const name of ["Matches disagree", "Too large a change", "A roll not pinned", "Mirrors switched off"]) expect(of(name), name).toBe("fault");
    expect(of("Stopped")).toBe("idle");
    expect(stripStatus(STATES.Measured!, { code: "busy", message: "x" })).toEqual({ state: "fault", title: "x", code: "busy" });
  });

  it("says at a glance that nothing can be measured while the mirrors are off", () => {
    expect(stripStatus(NO_SELF_CALIBRATION, null, statusView({ kind: "halted" }))).toMatchObject({ state: "fault", code: "halted" });
    expect(stripStatus(STATES.Measured!, null, true).state).toBe("ok");
  });

  it("marks the parameter that keeps Apply from working, and none as sound when the matches disagree", () => {
    const jump = Object.fromEntries(parameterRows(STATES["Too large a change"]!.estimate, SAVED).map(r => [r.name, r.status]));
    expect(jump).toMatchObject({ gaze: "ok", tiltL: "fault", tiltR: "ok", vergence: "idle" });
    expect(parameterRows(STATES["Matches disagree"]!.estimate, SAVED, true).some(r => r.status === "ok")).toBe(false);
  });

  it("names what keeps Measure from running", () => {
    const ready = { ready: true, mirror: {}, field: 0.2, motion_status: null };
    expect(measureBlock(ready)).toBeNull();
    for (const over of [{ ready: false }, { mirror: null }, { field: null }, { motion_status: statusView({ kind: "halted" }) }]) expect(measureBlock({ ...ready, ...over })).toBeTruthy();
  });

  it("reads each parameter in mrad beside its saved value", () => {
    const rows = parameterRows(STATES["A roll not pinned"]!.estimate, SAVED), by = Object.fromEntries(rows.map(r => [r.name, r]));
    expect(rows.map(r => r.name)).toEqual([...DRIFT_PARAMETERS]);
    expect(by.gaze).toMatchObject({ value: "+1.94", sigma: "±0.11", status: "ok" });
    expect(by.gaze!.saved).toBeCloseTo(0.075, 9);
    expect(by.vergence).toMatchObject({ status: "idle", statusTitle: "Weak · the saved value stays" });
    expect(by.rollL).toMatchObject({ status: "warning", bar: { value: expect.closeTo(0.29, 9) } });
    expect(parameterRows(null, { L: null, R: null }).every(r => r.bar === null && r.value === "—")).toBe(true);
  });

  it("scales the arrows by what is typical, not by the worst match", () => {
    const arrow = (x: number, inlier = true): ResidualArrow => ({ eye: "L", at: { x: 10, y: 20 }, before: { x, y: 0 }, after: { x: 0, y: 0.5 }, inlier });
    expect(arrowScale([])).toBe(200);
    expect(arrowScale([...Array(20).fill(arrow(4)), arrow(500, false)])).toBe(20);
    expect(arrowScale([arrow(1000)])).toBe(1);
    expect(arrowPath([arrow(4)], "before", 20)).toBe("M10.0 20.0l80.0 0.0");
  });

  it("keeps the same elements in every state", async () => {
    const shapes = new Set<string>();
    for (const state of Object.values({ ...STATES, none: NO_SELF_CALIBRATION })) {
      const session = { telemetry: { ready: true, mirror: {}, field: 0.2, motion_status: null, saved: SAVED, selfCalibration: state }, call: async () => {} };
      const html = await renderToString(createSSRApp({ render: () => h(SelfCalibrateStrip, { session: session as never }) }));
      shapes.add(JSON.stringify([html.match(/<button/g)?.length, html.match(/class="(line|parameter|number)/g)?.length, html.match(/state-glyph/g)?.length]));
    }
    expect([...shapes]).toHaveLength(1);
  });
});
