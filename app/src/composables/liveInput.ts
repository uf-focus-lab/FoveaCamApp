// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// Continuous input: every control shows its own value at once and sends the newest one once per frame.
// spec: docs/spec/application/shared-ui.md#continuous-input
import { computed, getCurrentScope, onScopeDispose, shallowRef, watch, type WritableComputedRef } from "vue";

/** A window that is hidden or covered mid-gesture stops its frames: the pending value leaves by then. */
const FRAME_TIMEOUT_MS = 100;

/** Run `flush` when the control unmounts or its window closes, whichever comes first. */
export function flushOnClose(flush: () => void) {
  const page = typeof window === "undefined" || !window.addEventListener ? undefined : window;
  page?.addEventListener("pagehide", flush);
  onScopeDispose(() => {
    page?.removeEventListener("pagehide", flush);
    flush();
  });
}

/** Forward the first value at once, then the newest one at each animation frame.
 *  Call `flush` before a gesture's release so the last value precedes it. */
export function frameLatest<T>(send: (value: T) => void) {
  let pending: { value: T } | undefined;
  let frame = 0;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const visible = () => typeof document !== "undefined" && !document.hidden && typeof requestAnimationFrame === "function";
  function flush() {
    const next = pending;
    pending = undefined;
    if (next) send(next.value);
  }
  function schedule() {
    frame = requestAnimationFrame(tick);
    timeout = setTimeout(tick, FRAME_TIMEOUT_MS);
  }
  function tick() {
    cancelAnimationFrame(frame);
    clearTimeout(timeout);
    frame = 0;
    if (!pending) return;
    schedule();
    flush();
  }
  function push(value: T) {
    pending = { value };
    // A hidden window runs no animation frames.
    if (!visible()) return flush();
    if (frame) return;
    schedule();
    flush();
  }
  if (getCurrentScope()) flushOnClose(flush);
  return { push, flush, drop: () => { pending = undefined; } };
}

/** Sends one value at a time; of those that come meanwhile only the newest follows. */
export function newestInTurn<T>(send: (value: T) => Promise<unknown>): (value: T) => Promise<unknown> {
  let waiting: (() => void) | undefined;
  let inFlight = false;
  function start(value: T) {
    waiting = undefined;
    inFlight = true;
    return send(value).finally(() => {
      inFlight = false;
      waiting?.();
    });
  }
  // The window's last edit is not lost with the answer it waits for.
  flushOnClose(() => waiting?.());
  return (value) => inFlight ? new Promise((resolve, reject) => {
    waiting = () => void start(value).then(resolve, reject);
  }) : start(value);
}

type XY = { x: number; y: number };
export const withinPixel = (a: XY, b: XY) => Math.hypot(a.x - b.x, a.y - b.y) < 1;

/** A value the session owns and a control edits: reads as the newest edit until the session
 *  has answered it and `live` agrees, or `settleMs` after the answer, when a correction shows.
 *  A correction waits while the control is `held`. `same` is equality, not nearness: a control
 *  that steps from its shown value would lose steps to an older, near value. */
export function useLocalEcho<T>(
  live: () => T,
  write: (value: T) => unknown,
  { same = Object.is, settleMs = 0, held = () => false }:
    { same?: (live: T, edit: T) => boolean; settleMs?: number; held?: () => boolean } = {},
): WritableComputedRef<T> {
  const edit = shallowRef<{ value: T; answered: boolean }>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const release = () => {
    clearTimeout(timer);
    edit.value = undefined;
  };
  function settle() {
    clearTimeout(timer);
    if (!edit.value?.answered || held()) return;
    if (same(live(), edit.value.value)) release();
    else timer = setTimeout(release, settleMs);
  }
  async function submit(mine: { value: T; answered: boolean }) {
    // The session client reports a failed call; the control then falls back to the live value.
    try { await write(mine.value); } catch { /* reported */ }
    if (edit.value !== mine) return;
    mine.answered = true;
    settle();
  }
  watch(live, now => {
    if (edit.value?.answered && !held() && same(now, edit.value.value)) release();
  });
  watch(held, settle, { flush: "sync" });
  onScopeDispose(() => clearTimeout(timer));
  return computed({
    get: () => edit.value ? edit.value.value : live(),
    set: value => {
      clearTimeout(timer);
      const mine = { value, answered: false };
      edit.value = mine;
      void submit(mine);
    },
  });
}

/** A control on values the session takes as a patch: shows its own newest edit until the
 *  session has answered it, then what is in force.
 *  spec: docs/spec/orchestration/orchestrator-protocol.md#patch */
export const usePatched = <T>(live: () => T, patch: (value: T) => Promise<unknown>): WritableComputedRef<T> =>
  useLocalEcho(live, newestInTurn(patch));
