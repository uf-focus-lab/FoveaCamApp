// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.

import { onScopeDispose, shallowRef } from "vue";

/** What main last pushed, null before its first. Only changes are pushed, so a window opened
 *  later starts from main's copy, unless a push came before it. */
export function useMainCopy<T>(subscribe: (cb: (value: T) => void) => () => void, current: () => Promise<T | null>) {
  const copy = shallowRef<T | null>(null);
  let pushed = false;
  onScopeDispose(subscribe((value) => {
    pushed = true;
    copy.value = value;
  }));
  void current().then((value) => { if (!pushed) copy.value = value; });
  return copy;
}
