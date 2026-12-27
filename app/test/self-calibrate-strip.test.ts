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
import { applyBlock, applyTitle, arrowPath, arrowScale, magnificationRows, measureBlock, parameterRows, stripStatus } from "@modules/calibrate-drift/self-calibrate-view";

const APPLICABLE = ["Measured", "One zoom weak, one too far", "Measured with a known range", "Rolls inconsistent, not applied", "Poses skipped", "A roll not pinned", "Stopped"];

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
    expect(of("Rolls inconsistent, not applied")).toBe("warning");
    for (const name of ["Matches disagree", "Too large a change", "Mirrors switched off"]) expect(of(name), name).toBe("fault");
    expect(of("Stopped")).toBe("idle");
    expect(stripStatus(STATES.Measured!, { code: "busy", message: "x" })).toEqual({ state: "fault", title: "x", code: "busy" });
  });

  it("says at a glance that nothing can be measured while the mirrors are off", () => {
    expect(stripStatus(NO_SELF_CALIBRATION, null, statusView({ kind: "halted" }))).toMatchObject({ state: "fault", code: "halted" });
    expect(stripStatus(NO_SELF_CALIBRATION, null, statusView({ kind: "waiting" }))).toMatchObject({ state: "decide", code: "waiting" });
    expect(stripStatus(STATES.Measured!, null, true).state).toBe("ok");
  });

  it("marks the parameter that keeps Apply from working, and none as sound when the matches disagree", () => {
    const jump = Object.fromEntries(parameterRows(STATES["Too large a change"]!, SAVED).map(r => [r.name, r.status]));
    expect(jump).toMatchObject({ gaze: "ok", tiltL: "fault", tiltR: "ok", vergence: "idle" });
    expect(parameterRows(STATES["Matches disagree"]!, SAVED, true).some(r => r.status === "ok")).toBe(false);
  });

  it("names what keeps Measure from running", () => {
    const ready = { ready: true, mirror: {}, field: 0.2, motion_status: null };
    for (const motion_status of [null, statusView({ kind: "waiting" })]) expect(measureBlock({ ...ready, motion_status })).toBeNull();
    for (const over of [{ ready: false }, { mirror: null }, { field: null }, { motion_status: statusView({ kind: "halted" }) }]) expect(measureBlock({ ...ready, ...over })).toBeTruthy();
  });

  it("reads each parameter in mrad beside its saved value", () => {
    const rows = parameterRows(STATES["A roll not pinned"]!, SAVED), by = Object.fromEntries(rows.map(r => [r.name, r]));
    expect(rows.map(r => r.name)).toEqual([...DRIFT_PARAMETERS]);
    expect(by.gaze).toMatchObject({ value: "+1.94", sigma: "±0.11", status: "ok" });
    expect(by.gaze!.saved).toBeCloseTo(0.075, 9);
    expect(by.vergence).toMatchObject({ status: "idle", statusTitle: "Weak · the saved value stays" });
    expect(by.rollL).toMatchObject({ status: "idle", kept: true, bar: { value: expect.closeTo(0.29, 9) } });
    expect(parameterRows(NO_SELF_CALIBRATION, { L: null, R: null }).every(r => r.bar === null && r.value === "—")).toBe(true);
  });

  it("marks an inconsistent parameter amber and strikes every one Apply leaves alone", () => {
    const of = (name: string) => Object.fromEntries(parameterRows(STATES[name]!, SAVED).map(r => [r.name, r]));
    const partial = of("Rolls inconsistent, not applied");
    expect(partial.rollL).toMatchObject({ status: "warning", kept: true, statusTitle: expect.stringMatching(/^Inconsistent.*saved value stays$/) });
    expect(partial.gaze).toMatchObject({ status: "ok", kept: false });
    expect(applyTitle(Object.values(partial))).toBe("Save the measured drift and zoom, but not Vergence, Roll L, Roll R");
    expect(applyTitle([{ label: "Pan", kept: false }])).toBe("Save the measured drift and zoom");
  });

  it("shows every magnification Apply would store, and strikes the ones it would not", async () => {
    const of = (name: string) => magnificationRows(STATES[name]!.magnification);
    expect(of("Measured")).toMatchObject([
      { label: "Zoom L", old: "9.13", value: "8.96", sigma: "±0.04", status: "ok", kept: false },
      { label: "Zoom R", old: "9.08", value: "8.94", status: "ok", kept: false },
    ]);
    expect(of("One zoom weak, one too far")).toMatchObject([{ status: "idle", kept: true }, { status: "warning", kept: true, bar: { value: 1 } }]);
    for (const { magnification } of Object.values(STATES)) for (const row of magnificationRows(magnification))
      expect(row.kept).toBe(magnification ? !magnification[row.eye].applies : false);
    expect(magnificationRows({ L: { stored: null, value: 6, sigma: 1e-3, pinned: true, applies: true }, R: STATES.Measured!.magnification!.R })[0])
      .toMatchObject({ old: "—", value: "6.00", bar: { value: 0 } });
    const session = { telemetry: { ready: true, mirror: {}, field: 0.2, motion_status: null, saved: SAVED, selfCalibration: STATES["One zoom weak, one too far"] }, call: async () => {} };
    const html = await renderToString(createSSRApp({ render: () => h(SelfCalibrateStrip, { session: session as never }) }));
    expect(html.match(/class="kept"[^>]*>[^<]*/g)?.map(m => m.split(">")[1])).toEqual(["+0.41", "9.05", "9.71"]);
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
