// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { onScopeDispose, ref, watch, type Ref } from "vue";

const STALL_MS = 3_000;

/** True once `active` has lasted the window with `sign` unchanged. */
export function useStalled(active: () => boolean, sign: () => unknown, windowMs = STALL_MS): Ref<boolean> {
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
