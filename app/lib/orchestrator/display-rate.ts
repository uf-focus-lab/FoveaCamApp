// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// The rate this window's display can show frames at.
// spec: docs/spec/orchestration/core-streams.md#demand

import { computed, ref, type Ref } from "vue";
import { surface } from "@lib/surface/client.js";

const GIVE_UP_MS = 500;
/** A hidden window gets no animation frames to measure by. */
const UNMEASURED_HZ = 120;

const waited = ref(false);
let waiting = false;

/** As the frame surface measures it, so it follows the window to another
 *  display; undefined for the first moments of a window. */
export function useDisplayRate(): Readonly<Ref<number | undefined>> {
  surface.start();
  if (!waiting) {
    waiting = true;
    setTimeout(() => (waited.value = true), GIVE_UP_MS);
  }
  return computed(() => surface.rate.value ?? (waited.value ? UNMEASURED_HZ : undefined));
}
