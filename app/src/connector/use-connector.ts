// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// One subscription per window to the connector's state and log, shared by every component that shows them.

import { onUnmounted, ref, shallowRef } from "vue";
import type { Operation } from "@lib/connector/types";
import { mergeOperations, NO_CONNECTOR } from "./model";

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

const operations = shallowRef<Operation[]>([]);
let logUsers = 0;
let stopLog: (() => void) | undefined;

export function useOperations() {
  if (logUsers++ === 0) {
    const bridge = window.foveaBridge;
    operations.value = [];
    stopLog = bridge.onConnectorOperations(batch => { operations.value = mergeOperations(operations.value, batch); });
    void bridge.watchConnectorLog(true).then(backlog => { operations.value = mergeOperations(backlog, operations.value); });
  }
  onUnmounted(() => {
    if (--logUsers) return;
    stopLog?.();
    void window.foveaBridge.watchConnectorLog(false);
  });
  return operations;
}

/** Epoch ms, ticking once a second while the caller is mounted. */
export function useClock() {
  const now = ref(Date.now());
  const timer = setInterval(() => { now.value = Date.now(); }, 1000);
  onUnmounted(() => clearInterval(timer));
  return now;
}
