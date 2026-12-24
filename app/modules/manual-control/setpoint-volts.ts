// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { shallowRef, watch } from "vue";
import { radians, isEmpty } from "@lib/util";
import { frameLatest } from "@src/composables/liveInput";
import type { VoltPair, VoltPreviewQuery } from "./contract";

type SetPoint = readonly (number | undefined)[];

/** Mirror volts of every set-point, asked for once per frame while a control moves them. */
export function useSetpointVolts(
  points: () => readonly SetPoint[] | null,
  /** What else moves the volts: the pose the set-points leave to the sliders. */
  pose: () => unknown[],
  preview: (queries: VoltPreviewQuery[]) => Promise<VoltPair[]>,
) {
  const volts = shallowRef<VoltPair[]>([]);
  let newest = 0;
  const ask = frameLatest(async (output: readonly SetPoint[]) => {
    const request = ++newest;
    const next = output.length ? await preview(output.map(([x, y, d, s]) => ({
      value: { x: radians(x!), y: radians(y!) },
      distance_mm: isEmpty(d) ? undefined : d * 1000,
      shift_deg: isEmpty(s) ? undefined : s,
    }))).catch(() => undefined) : [];
    if (next && request === newest) volts.value = next;
  });
  watch(() => [points(), ...pose()], () => ask.push(points() ?? []), { immediate: true });
  return volts;
}
