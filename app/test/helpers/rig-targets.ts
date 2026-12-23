// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { defaultProgram, defaultTarget } from "@modules/multi-fovea/planner/defaults";
import type { TargetDefinition } from "@modules/multi-fovea/planner/targets";

/** One target of each program: a stereo object, a ring on L and a strip on R. */
export function rigTargets(exposureUs = 2_000): TargetDefinition[] {
  const target = (id: string, index: number, kind: TargetDefinition["program"]["kind"], eyes: TargetDefinition["eyes"]) => {
    const { label, program } = defaultProgram(kind);
    if (program.kind !== "object") program.profile.scan_amp = 0.1;
    return { ...defaultTarget({ x: (index - 1) * 0.004, y: 0 }), id, label, eyes, program };
  };
  return [
    { ...target("A", 0, "object", "stereo"), program: { kind: "object", exposureUs } },
    target("B", 1, "ring", "L"),
    target("C", 2, "strip", "R"),
  ];
}
