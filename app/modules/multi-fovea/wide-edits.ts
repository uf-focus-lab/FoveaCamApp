// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { reactive } from "vue";
import { flushOnClose } from "@src/composables/liveInput";
import type { WideControl } from "./contract";

const WIDE_CONTROLS = ["fps", "gainDb", "exposureUs"] as const satisfies WideControl[];
/** A camera write restarts its timing, so a burst of steps lands as one. */
const REST_MS = 140;

/** Wide-camera edits not yet answered: sent in order once the steps rest, the last ones as the panel closes. */
export function useWideEdits(send: (key: WideControl, value: number) => Promise<unknown>) {
  const edits = reactive<Partial<Record<WideControl, number>>>({});
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: { key: WideControl; value: number } | undefined;
  let closed = false;

  function edit(key: WideControl, value: number) {
    edits[key] = value;
    clearTimeout(timer);
    timer = setTimeout(flush, REST_MS);
  }

  async function flush() {
    if (inFlight || closed) return;
    try {
      for (const key of WIDE_CONTROLS) {
        const value = edits[key];
        if (value === undefined || closed) continue;
        inFlight = { key, value };
        await send(key, value).catch(() => {});
        if (edits[key] === value) delete edits[key];
      }
    } finally {
      inFlight = undefined;
      if (Object.keys(edits).length) void flush();
    }
  }

  flushOnClose(() => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    for (const key of WIDE_CONTROLS) {
      const value = edits[key];
      if (value !== undefined && !(inFlight?.key === key && inFlight.value === value)) void send(key, value).catch(() => {});
    }
  });
  return { edits, edit };
}
