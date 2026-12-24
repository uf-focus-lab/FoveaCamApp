// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { effectScope, nextTick, ref } from "vue";
import { useSetpointVolts } from "@modules/manual-control/setpoint-volts";
import type { VoltPair, VoltPreviewQuery } from "@modules/manual-control/contract";

let frames: (() => void)[] = [];
beforeEach(() => {
  vi.stubGlobal("document", { hidden: false });
  vi.stubGlobal("requestAnimationFrame", (fn: () => void) => frames.push(fn));
  vi.stubGlobal("cancelAnimationFrame", () => {});
});
afterEach(() => { frames = []; vi.unstubAllGlobals(); });
const settle = () => new Promise(resolve => setTimeout(resolve));
const pair = (x: number): VoltPair => ({ l: { x, y: 0 }, r: { x, y: 0 } });

it("asks once per frame while a slider moves, and an older answer never replaces a newer one", async () => {
  const verge = ref(0);
  const asked: VoltPreviewQuery[][] = [], answers: ((volts: VoltPair[]) => void)[] = [];
  const scope = effectScope();
  const volts = scope.run(() => useSetpointVolts(() => [[1, 2, 3]], () => [verge.value], queries => {
    asked.push(queries);
    return new Promise(resolve => answers.push(resolve));
  }))!;
  expect(asked[0][0].distance_mm).toBe(3000);
  for (let i = 1; i <= 10; i++) { verge.value = i; await nextTick(); }
  expect(asked).toHaveLength(1);
  frames.shift()!();
  expect(asked).toHaveLength(2);
  answers[1]([pair(2)]);
  await settle();
  answers[0]([pair(1)]);
  await settle();
  expect(volts.value).toEqual([pair(2)]);
  scope.stop();
});

it("asks nothing without set-points", async () => {
  const preview = vi.fn();
  const scope = effectScope();
  const volts = scope.run(() => useSetpointVolts(() => null, () => [], preview))!;
  await settle();
  expect(preview).not.toHaveBeenCalled();
  expect(volts.value).toEqual([]);
  scope.stop();
});
