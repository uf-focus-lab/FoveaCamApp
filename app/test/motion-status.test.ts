import { describe, expect, it } from "vitest";
import { isHalt, MotionStatusError, statusOf, statusOver, statusView } from "@lib/motion-status";

describe("statusView", () => {
  it("stands over the eye it names, over both when it names none", () => {
    const over = (status: Parameters<typeof statusView>[0]) => (["L", "R"] as const).map((eye) => statusOver(statusView(status), eye)?.text);
    expect(over({ kind: "refused", eye: "L", fault: "Range" })).toEqual(["L Range", undefined]);
    expect(over({ kind: "halted" })).toEqual(["halted", "halted"]);
  });

  it("names a refused eye by its planner fault", () => {
    expect(statusView({ kind: "refused", eye: "L", fault: "Accel" }))
      .toMatchObject({ state: "fault", text: "L Accel", title: "L eye · Refused · Accel · beyond the mirror acceleration limit" });
  });

  it("names every precondition by its kind", () => {
    expect(statusView({ kind: "noController" }).text).toBe("no controller");
    expect(statusView({ kind: "uncalibrated" }).text).toBe("uncalibrated");
    expect(statusView({ kind: "noCameras" }).text).toBe("no cameras");
    expect(statusView({ kind: "cameraRate", eye: "L", detail: "maximum 30 Hz" }))
      .toMatchObject({ text: "L camera rate", title: "L eye · Camera frame rate below the scan rate · maximum 30 Hz" });
    expect(statusView({ kind: "stopped", detail: "clock lapsed" })).toMatchObject({ text: "stopped", title: "Stopped · clock lapsed" });
  });

  it("shows a stop of the planner's own as a halt that a command ends", () => {
    const stalled = statusView({ kind: "waiting", fault: "hostStale" });
    expect(stalled).toMatchObject({ state: "fault", kind: "waiting", text: "halted", title: "Stopped: the app stalled" });
    expect(statusView({ kind: "waiting", fault: "plannerSilent" }).title).toBe("Stopped: planner silent");
    expect([stalled, statusView({ kind: "halted" }), statusView({ kind: "waiting" }), null].map(isHalt)).toEqual([true, true, false, false]);
  });

  it("names a stream fault and a mirror output refusal", () => {
    expect(statusView({ kind: "stream", fault: "underrun" }))
      .toMatchObject({ text: "underrun", title: "Underrun · the mirror ran out of planned path" });
    expect(statusView({ kind: "stream", eye: "R", fault: "lateSplice" })).toMatchObject({ text: "R late splice" });
    expect(statusView({ kind: "stream", fault: "logDropped" }))
      .toMatchObject({ text: "dropped log", title: "Dropped log · the controller dropped log lines over its rate limit" });
    expect(statusView({ kind: "stream", fault: "lead", detail: "planning outlasts the lead and reserve" }))
      .toMatchObject({ title: "Lead · planning outlasts the lead and reserve" });
    expect(statusView({ kind: "output", detail: "drivers off" })).toMatchObject({ state: "fault", text: "output refused" });
  });
});

describe("statusOf", () => {
  it("reads a named error, a planner refusal, else a failure", () => {
    expect(statusOf(new MotionStatusError({ kind: "readout", eye: "R" }))).toEqual({ kind: "readout", eye: "R" });
    expect(statusOf(Object.assign(new Error("follow refused"), { code: "Range" })))
      .toEqual({ kind: "refused", eye: null, fault: "Range", detail: "follow refused" });
    expect(statusOf(Object.assign(new Error("follow refused"), { code: "Slew", lane: "R" }))).toMatchObject({ eye: "R" });
    expect(statusOf(new Error("something new"))).toEqual({ kind: "failed", detail: "something new" });
  });
});
