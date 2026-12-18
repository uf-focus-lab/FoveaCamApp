// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.

/** The measured command-to-mirror lag of a rig in the baseline (120 Hz)
 *  profile, or undefined for an unmeasured rig. The planner's ideal plant uses
 *  it until a mirror record replaces it. */
export function baselineMirrorLagUs(
  controller: string | undefined,
  cameras: { L: string; R: string },
): number | undefined {
  // 2026-12-15 pulsed LED midpoint test on the 120 Hz filter.
  if (controller === "19160280" && cameras.L === "24044020" && cameras.R === "24155467") return 5_350;
}
