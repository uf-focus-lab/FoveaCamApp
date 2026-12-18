import { expect, it } from "vitest";
import { rigTargets } from "@modules/multi-fovea/planner/defaults";
import { refusedKeys } from "@modules/multi-fovea/planner/refusal";
import type { TargetDefinition } from "@modules/multi-fovea/planner/targets";

const scanned = () => rigTargets().find((t): t is TargetDefinition & { program: { kind: "ring" | "strip" } } =>
  t.program.kind !== "object")!;

it("names the controls edited since the accepted target", () => {
  const accepted = scanned();
  const next = structuredClone(accepted);
  next.program.profile.scan_hz += 1;
  next.program.profile.scan_amp *= 2;
  expect(refusedKeys(next, accepted, "Slew")).toEqual(["scan_hz", "scan_amp"]);
});

it("falls back to the controls the fault kind names", () => {
  const target = scanned();
  expect(refusedKeys(target, target, "Range")).toEqual([target.location.kind === "fixed" ? "aim" : "aimOffset", "scan_amp"]);
  expect(refusedKeys(target, undefined, "Shape")).toContain("scan_window");
  expect(refusedKeys(target, undefined, "Late")).toEqual(["scan_hz", "scan_amp"]);
  const object = rigTargets().find(t => t.program.kind === "object");
  if (object) expect(refusedKeys(object, undefined, "Accel")).toEqual(["exposureUs"]);
});
