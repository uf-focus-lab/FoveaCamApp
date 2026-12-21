// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// RENDERER-ONLY composable: the LIVE per-triple stereo baseline (mm) for the calibrate-*
// marker overlays. Opens the leased triple's ["triples", <hash>] doc reactively via
// Store.open, so a Settings edit to baseline_mm reflects in the open window's marker
// spacing live (`resolveBaseline`: triple > 200). Vue-importing → do NOT import from a session.
// spec: docs/spec/application/calibration.md#triple-baseline

import { computed, ref, watch, type ComputedRef } from "vue";
import Store from "./store.js";
import { resolveBaseline, type TripleConfig } from "./calibration-data.js";

/**
 * A live `computed<number>` of the resolved baseline (mm) for the triple at
 * `configPath` (the session-published store path); 200 before a triple is leased.
 *
 * @param configPath reactive getter for the session's `state.configPath`
 *   (`["triples", <hash>]`, or an empty array pre-lease).
 */
export function useTripleBaseline(
  configPath: () => readonly string[] | undefined,
): ComputedRef<number> {
  const doc = ref<TripleConfig | null>(null);
  watch(
    configPath,
    async (path) => {
      doc.value = path && path.length ? await Store.open<TripleConfig>([...path]) : null;
    },
    { immediate: true },
  );
  return computed(() => resolveBaseline(doc.value?.baseline_mm));
}
