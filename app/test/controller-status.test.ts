import { expect, it } from "vitest";
import {
  bindStatus,
  calibrationStatus,
  calibrationTitle,
  grantTitle,
  missedTitle,
  profileMark,
  recordStatus,
} from "@src/components/controller-status";
import { motionFaultTitle, refusedTitle } from "@lib/motion-status";

it("names the profile and the refused grant", () => {
  expect(grantTitle({ profile: "lifted", grant: "granted" })).toBe("Lifted profile");
  expect(grantTitle({ profile: "baseline", grant: "bindMismatch" }))
    .toBe("Baseline profile, 120 Hz filter · a camera does not match the binding");
  expect(missedTitle("baseline", { profile: "lifted", grant: "granted" })).toBe("Profile: asked baseline, running lifted");
});

it("names the failing role and reason of the controller calibration", () => {
  expect(calibrationTitle({ state: "valid", role: null, reason: null })).toBe("Controller calibration valid");
  expect(calibrationTitle({ state: "invalid", role: "R", reason: "serial mismatch" }))
    .toBe("Controller calibration invalid · right camera: serial mismatch");
  expect(calibrationTitle({ state: "reassigned", role: "C", reason: null }))
    .toBe("Controller calibration valid, reassigned camera · center camera");
});

it("adds the records waiting for a disable", () => {
  expect(calibrationTitle({ state: "valid", role: null, reason: null }, 2))
    .toBe("Controller calibration valid · 2 records wait for the mirror drivers to disable before writing");
});

it("marks the profile by shape: filled lifted, rings for baseline", () => {
  expect(profileMark({ profile: "lifted", grant: "granted" })).toBe("lifted");
  expect(profileMark({ profile: "baseline", grant: "noBind" })).toBe("refused");
  expect(profileMark({ profile: "baseline", grant: "notRequested" })).toBe("idle");
  expect(profileMark({ profile: "unknown", grant: "unknown" })).toBe("idle");
  expect(profileMark(null)).toBe("idle");
});

it("gates the calibration glyph on the connection", () => {
  const calibration = { state: "valid", role: null, reason: null } as const;
  expect(calibrationStatus({ connected: false, calibration, store: null }))
    .toEqual({ state: "idle", title: "Controller calibration unknown · controller disconnected" });
  expect(calibrationStatus({ connected: true, calibration, store: null }).state).toBe("ok");
  expect(calibrationStatus({ connected: true, calibration: { state: "invalid", role: "L", reason: null }, store: null }).state)
    .toBe("fault");
  const store = { revision: 1, digest: 0, safeMode: false, storeIgnored: false, pending: 1, records: [] };
  expect(calibrationStatus({ connected: true, calibration, store }).title).toContain("1 record waits");
});

it("reads binding and record states aloud", () => {
  expect(bindStatus("mismatch")).toEqual({ state: "fault", title: "Serial differs from binding" });
  expect(bindStatus(null)).toEqual({ state: "idle", title: "Not bound yet" });
  expect(recordStatus({ status: "badCrc", schema: 3 })).toEqual({ state: "fault", title: "CRC mismatch · schema 3" });
});

it("names planner refusals in words", () => {
  expect(refusedTitle("Range")).toBe("Refused · Range · beyond the mirror range");
  expect(refusedTitle("Shape", "The return leaves no sweep")).toBe("Refused · Shape · The return leaves no sweep");
  expect(refusedTitle("Novel")).toBe("Refused · Novel");
  expect(motionFaultTitle("Slew")).toBe("Refused · Slew · faster than the mirror slew limit");
  expect(motionFaultTitle("underrun")).toBe("Underrun · the mirror ran out of planned path");
  expect(motionFaultTitle("guardClamped")).toBe("Guard clamped · the controller clamped the mirror command into its safe envelope");
  expect(motionFaultTitle("novel")).toBe("Motion fault · novel");
});
