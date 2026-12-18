import { expect, it } from "vitest";
import { calibrationTitle, grantTitle } from "@src/components/controller-status";

it("names the profile and the refused grant", () => {
  expect(grantTitle({ profile: "lifted", grant: "granted" })).toBe("Lifted profile");
  expect(grantTitle({ profile: "baseline", grant: "bindMismatch" }))
    .toBe("Baseline profile, 120 Hz filter · a camera does not match the binding");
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
