// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// One subscription per window to the connector's state, shared by every component that shows them.

import { onUnmounted, shallowRef } from "vue";
import { NO_CONNECTOR } from "./model";

const state = shallowRef(NO_CONNECTOR);
let stateUsers = 0;
let stopState: (() => void) | undefined;

export function useConnectorState() {
  if (stateUsers++ === 0) {
    let pushed = false;
    const bridge = window.foveaBridge;
    stopState = bridge.onConnectorState(next => { pushed = true; state.value = next; });
    void bridge.getConnectorState().then(first => { if (!pushed) state.value = first; });
  }
  onUnmounted(() => { if (--stateUsers === 0) stopState?.(); });
  return state;
}
