// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// A command that moves hardware takes two clicks: the first arms it, the second runs it.
// spec: docs/spec/application/shared-ui.md#connector

import { getCurrentScope, onScopeDispose, readonly, ref } from "vue";

export const ARMED_MS = 3000;

export function useArmed() {
  const armed = ref<string | null>(null);
  let timer: ReturnType<typeof setTimeout> | undefined;
  function disarm() {
    clearTimeout(timer);
    armed.value = null;
  }
  /** Whether this click runs the command. */
  function press(id: string, moves: boolean): boolean {
    const run = !moves || armed.value === id;
    disarm();
    if (run) return true;
    armed.value = id;
    timer = setTimeout(disarm, ARMED_MS);
    return false;
  }
  if (getCurrentScope()) onScopeDispose(disarm);
  return { armed: readonly(armed), press };
}
