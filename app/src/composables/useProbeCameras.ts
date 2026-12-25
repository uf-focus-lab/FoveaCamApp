// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------

import { onScopeDispose, shallowRef } from "vue";
import type { ProbeCamera } from "@lib/orchestrator/probe";

/** The enumerate-only probe's camera list, null before its first. The probe
 *  posts only changes, so a window opened later starts from main's copy. */
export function useProbeCameras() {
  const cameras = shallowRef<ProbeCamera[] | null>(null);
  const bridge = window.foveaBridge;
  let pushed = false;
  onScopeDispose(bridge.onProbeCameras((list) => {
    pushed = true;
    cameras.value = list;
  }));
  void bridge.getProbeCameras().then((list) => { if (!pushed) cameras.value = list; });
  return cameras;
}
