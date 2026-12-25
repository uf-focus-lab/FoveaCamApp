// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// The rate this window's display can show frames at.
// spec: docs/spec/orchestration/core-streams.md#demand

import { shallowRef, type Ref } from "vue";
import { surface } from "@lib/surface/client.js";

const page = typeof document === "undefined" ? undefined : document;

/** Whether any of this window can be seen; a covered or minimized one asks for no frames. */
export const pageShown = shallowRef(!page?.hidden);
page?.addEventListener("visibilitychange", () => (pageShown.value = !page.hidden));

/** As the frame surface measures it, so it follows the window to another
 *  display; undefined until it has. */
export function useDisplayRate(): Readonly<Ref<number | undefined>> {
  surface.start();
  return surface.rate;
}
