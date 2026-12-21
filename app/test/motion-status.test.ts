import { describe, expect, it } from "vitest";
import { MotionStatusError, statusOf, statusView } from "@lib/motion-status";

describe("statusView", () => {
  it("names a refused eye by its planner fault", () => {
    expect(statusView({ kind: "refused", eye: "L", fault: "Accel" }))
      .toMatchObject({ state: "warning", text: "L Accel", title: "L eye · Refused · beyond the mirror acceleration limit" });
  });

  it("names every precondition by its kind", () => {
    expect(statusView({ kind: "noController" }).text).toBe("no controller");
    expect(statusView({ kind: "uncalibrated" }).text).toBe("uncalibrated");
    expect(statusView({ kind: "noCameras" }).text).toBe("no cameras");
    expect(statusView({ kind: "cameraRate", eye: "L", detail: "maximum 30 Hz" }))
      .toMatchObject({ text: "L camera rate", title: "L eye · Camera frame rate below the scan rate · maximum 30 Hz" });
    expect(statusView({ kind: "stopped", detail: "clock lapsed" })).toMatchObject({ text: "stopped", title: "Stopped · clock lapsed" });
  });

  it("names a stream fault and a mirror output refusal", () => {
    expect(statusView({ kind: "stream", fault: "underrun" }))
      .toMatchObject({ text: "underrun", title: "Underrun · the mirror ran out of planned path" });
    expect(statusView({ kind: "output", detail: "drivers off" })).toMatchObject({ state: "fault", text: "mirror output" });
  });
});

describe("statusOf", () => {
  it("reads a named error, a planner refusal, else a failure", () => {
    expect(statusOf(new MotionStatusError({ kind: "readout", eye: "R" }))).toEqual({ kind: "readout", eye: "R" });
    expect(statusOf(Object.assign(new Error("follow refused"), { code: "Range" })))
      .toEqual({ kind: "refused", fault: "Range", detail: "follow refused" });
    expect(statusOf(new Error("something new"))).toEqual({ kind: "failed", detail: "something new" });
  });
});
