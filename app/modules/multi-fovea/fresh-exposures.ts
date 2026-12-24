// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { computed } from "vue";
import { useStalled } from "@src/composables/useStalled";
import type { TargetExposure } from "./contract";
import { RATE_WINDOW_MS } from "./tour-rates";

/** The newest Ok exposure's identity. */
export const lastOk = (exposures: readonly TargetExposure[]) =>
  arrival(exposures.findLast(e => e.record.status === "Ok"));

const arrival = (e: TargetExposure | undefined) =>
  e && `${e.id}:${e.record.visitId}:${e.record.triggerNs}:${e.record.status}`;

/** True while an exposure arrived within the rate window. */
export function useFreshExposures(exposures: () => readonly TargetExposure[], windowMs = RATE_WINDOW_MS) {
  const newest = computed(() => arrival(exposures().at(-1)));
  const arrived = () => newest.value !== undefined;
  const stalled = useStalled(arrived, () => newest.value, windowMs);
  return computed(() => arrived() && !stalled.value);
}
