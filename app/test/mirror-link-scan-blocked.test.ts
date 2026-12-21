import { describe, expect, it } from "vitest";
import { scanBlockedText } from "../modules/mirror-link/scan-blocked";

const none = { L: null, R: null };

describe("scanBlockedText", () => {
  it("names the eye and planner fault of a refused plan", () => {
    const refused = { L: { fault: "Accel", keys: ["scan_hz"], detail: "scan refused: Accel (L)" }, R: null };
    expect(scanBlockedText("scan start failed: L planner refused the scan (scan refused: Accel (L))", "refused", refused))
      .toBe("idle — L Accel");
  });

  it("names the start precondition that failed", () => {
    expect(scanBlockedText("no controller connected", "refused", none)).toBe("idle — no controller");
    expect(scanBlockedText("mirror calibration not loaded yet", "refused", none)).toBe("idle — uncalibrated");
    expect(scanBlockedText("no camera triple leased", "refused", none)).toBe("idle — no cameras");
    expect(scanBlockedText("L camera's maximum frame rate (30 Hz) is below the minimum scan frequency", "refused", none))
      .toBe("idle — camera rate");
    expect(scanBlockedText("scan start failed: L Snake batch cadence exceeds camera readout.", "refused", none))
      .toBe("idle — readout");
    expect(scanBlockedText("scan start failed: camera refused both ExposureMode=TriggerWidth and ExposureMode=Timed", "refused", none))
      .toBe("idle — exposure");
  });

  it("keeps a stop and an unnamed reason terse", () => {
    expect(scanBlockedText("clock lapsed — press Start once it recovers", "stopped", none)).toBe("idle — stopped");
    expect(scanBlockedText("scan start failed: something new", "refused", none)).toBe("idle — refused");
  });
});
