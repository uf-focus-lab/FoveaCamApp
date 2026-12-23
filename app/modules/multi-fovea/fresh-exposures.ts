// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { onScopeDispose, ref, watch, type Ref } from "vue";
import type { TargetExposure } from "./contract";
import { RATE_WINDOW_MS } from "./tour-rates";

/** True once `active` has lasted the window with `sign` unchanged. */
export function useStalled(active: () => boolean, sign: () => unknown, windowMs = RATE_WINDOW_MS): Ref<boolean> {
  const stalled = ref(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  watch([active, sign], ([on]) => {
    clearTimeout(timer);
    stalled.value = false;
    if (on) timer = setTimeout(() => { stalled.value = true; }, windowMs);
  }, { immediate: true });
  onScopeDispose(() => clearTimeout(timer));
  return stalled;
}

/** The newest Ok exposure's identity. */
export const lastOk = (exposures: readonly TargetExposure[]) =>
  arrival(exposures.findLast(e => e.record.status === "Ok"));

const arrival = (e: TargetExposure | undefined) =>
  e && `${e.id}:${e.record.visitId}:${e.record.triggerNs}:${e.record.status}`;

/** True while an exposure arrived within the rate window. */
export function useFreshExposures(exposures: () => readonly TargetExposure[], windowMs = RATE_WINDOW_MS): Ref<boolean> {
  const fresh = ref(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  watch(() => arrival(exposures().at(-1)), key => {
    clearTimeout(timer);
    fresh.value = key !== undefined;
    if (key !== undefined) timer = setTimeout(() => { fresh.value = false; }, windowMs);
  }, { immediate: true });
  onScopeDispose(() => clearTimeout(timer));
  return fresh;
}
