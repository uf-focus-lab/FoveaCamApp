// A window opened after the probe's last post still lists the cameras: it
// starts from main's copy, which no push already received is replaced by.

import { afterEach, expect, it, vi } from "vitest";
import { effectScope } from "vue";
import type { ProbeCamera } from "@lib/orchestrator/probe";
import { useProbeCameras } from "@src/composables/useProbeCameras";

const cam = (serial: string): ProbeCamera => ({ vendor: "FLIR", model: "BFS", serial });
afterEach(() => vi.unstubAllGlobals());

function open(current: ProbeCamera[] | null) {
  let push!: (list: ProbeCamera[]) => void;
  const off = vi.fn();
  vi.stubGlobal("window", { foveaBridge: {
    onProbeCameras: (cb: typeof push) => { push = cb; return off; },
    getProbeCameras: async () => current,
  } });
  const scope = effectScope();
  return { cameras: scope.run(useProbeCameras)!, push: (list: ProbeCamera[]) => push(list), close: () => scope.stop(), off };
}

it("a window opened after the last post lists the cameras without another one", async () => {
  const w = open([cam("A"), cam("B")]);
  expect(w.cameras.value).toBeNull();
  await Promise.resolve();
  expect(w.cameras.value).toEqual([cam("A"), cam("B")]);
  w.push([]);
  expect(w.cameras.value).toEqual([]);
  w.close();
  expect(w.off).toHaveBeenCalledOnce();
});

it("a push that beats the current list stands, and no list yet stays null", async () => {
  const w = open([cam("A")]);
  w.push([cam("B")]);
  await Promise.resolve();
  expect(w.cameras.value).toEqual([cam("B")]);
  const early = open(null);
  await Promise.resolve();
  expect(early.cameras.value).toBeNull();
});
