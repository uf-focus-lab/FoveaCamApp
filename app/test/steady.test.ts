// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { expect, it } from "vitest";
import { effect, reactive, readonly, shallowRef } from "vue";
import { reuseEqual, steadyFields } from "@src/composables/steady";

const geometry = (x = 0) => ({ scope: { L: { points: [{ x, y: 1 }, { x: 2, y: 3 }] }, R: { points: [{ x: 5, y: 6 }] } }, zone: [1, 2] });

it("keeps the identity of every part that did not change, without writing its inputs", () => {
  const before = geometry(), after = geometry(9);
  const kept = reuseEqual(before, after);
  expect(kept).toEqual(after);
  expect(kept.scope.R).toBe(before.scope.R);
  expect(kept.scope.L.points[1]).toBe(before.scope.L.points[1]);
  expect(kept.scope.L).not.toBe(before.scope.L);
  expect(after.scope.R).not.toBe(before.scope.R);
  expect(reuseEqual(before, geometry())).toBe(before);
});

it("sees shorter lists, dropped keys and keys set to undefined as changes", () => {
  expect(reuseEqual([1, 2], [1])).toEqual([1]);
  expect(reuseEqual({ a: 1, b: 2 }, { a: 1 })).toEqual({ a: 1 });
  expect(Object.keys(reuseEqual<object>({ a: undefined }, { b: undefined }))).toEqual(["b"]);
  expect(reuseEqual<unknown>({ a: 1 }, null)).toBeNull();
});

it("re-runs a reader only when the field or part it reads changed", () => {
  const live = shallowRef(geometry());
  const telemetry = readonly(reactive({ live }));
  const fields = steadyFields(() => telemetry.live);
  const runs = { zone: 0, scope: 0 };
  effect(() => { void fields.zone; runs.zone++; });
  effect(() => { void fields.scope; runs.scope++; });
  for (let i = 0; i < 30; i++) live.value = geometry();
  expect(runs).toEqual({ zone: 1, scope: 1 });
  live.value = geometry(4);
  expect(runs).toEqual({ zone: 1, scope: 2 });
  expect(fields.scope.L.points[0].x).toBe(4);
});
