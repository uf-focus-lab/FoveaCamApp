// Copyright (c) 2026 Yuxuan Zhang. MIT license.
import type { TrajectorySpec } from "@orchestrator/controller";

export function staticTourLanes(spec: TrajectorySpec) {
  return (["L", "R"] as const).map(eye => {
    const originalMarkers: number[] = [];
    const markers = (spec.markers ?? []).flatMap((marker, i) => {
      const mask = marker.cameras ?? ["L", "R"];
      if (typeof mask === "number" ? !(mask & (eye === "L" ? 2 : 4)) : !mask.includes(eye)) return [];
      originalMarkers.push(i);
      return [{ ...marker, cameras: [eye] }];
    });
    const lane: TrajectorySpec = { ...spec, markers, leftOnly: eye === "L", rightOnly: eye === "R" };
    return { eye, spec: lane, originalMarkers };
  });
}
