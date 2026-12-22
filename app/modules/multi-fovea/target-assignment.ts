// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { TargetDefinition } from "./planner/targets";
import type { Eye } from "@lib/eyes";

export type Assignment = "stereo" | "mono" | "off";

export function assignment(target: TargetDefinition): Assignment {
  return !target.enabled ? "off" : target.eyes === "stereo" ? "stereo" : "mono";
}

export function isAutoMono(target: TargetDefinition): boolean {
  return assignment(target) === "mono" && !!target.autoEye;
}

function apply(target: TargetDefinition, enabled: boolean, eyes: TargetDefinition["eyes"], auto = false) {
  target.enabled = enabled;
  target.eyes = eyes;
  if (auto) target.autoEye = true;
  else delete target.autoEye;
  if (!enabled || (eyes !== "stereo" && target.program.kind !== "object")) target.autoVergence = false;
}

export function setAssignment(target: TargetDefinition, mode: Assignment, chooseEye: () => Eye) {
  if (assignment(target) === mode) return;
  if (mode === "mono") apply(target, true, target.eyes === "stereo" ? chooseEye() : target.eyes, true);
  else if (mode === "stereo") apply(target, true, "stereo");
  else apply(target, false, target.eyes);
}

export function setAutoMono(target: TargetDefinition, auto: boolean) {
  if (assignment(target) === "mono") apply(target, true, target.eyes, auto);
}

export function toggleEye(target: TargetDefinition, eye: Eye) {
  if (isAutoMono(target)) return;
  if (!target.enabled) apply(target, true, eye);
  else if (target.eyes === "stereo") apply(target, true, eye === "L" ? "R" : "L");
  else if (target.eyes === eye) apply(target, false, eye);
  else apply(target, true, "stereo");
}

export function transferEye(target: TargetDefinition, eye: Eye) {
  if (assignment(target) === "mono" && !target.autoEye) target.eyes = eye;
}
