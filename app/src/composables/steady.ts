// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { computed, toRaw, type ComputedRef } from "vue";

const isPlain = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype;

/** `next`, with every part equal to its counterpart in `previous` taken from there,
 *  so an unchanged value keeps its identity. Neither argument is written. */
export function reuseEqual<T>(previous: unknown, next: T): T {
  if (Object.is(previous, next)) return next;
  const lists = Array.isArray(previous) && Array.isArray(next);
  if (!lists && !(isPlain(previous) && isPlain(next))) return next;
  const from = previous as Record<string, unknown>;
  const merged = (lists ? [...next as unknown[]] : { ...next }) as Record<string, unknown>;
  const keys = Object.keys(merged);
  let same = keys.length === Object.keys(from).length;
  for (const key of keys) {
    merged[key] = reuseEqual(from[key], merged[key]);
    same &&= key in from && Object.is(merged[key], from[key]);
  }
  return (same ? previous : merged) as T;
}

/** A computed whose unchanged parts keep their identity: what reads it re-runs on a change only. */
export const steady = <T>(source: () => T): ComputedRef<T> =>
  computed<T>(previous => reuseEqual(previous, toRaw(source())));

/** The fields of a telemetry object, each `steady` and tracked on its own. */
export function steadyFields<T extends object>(source: () => T): Readonly<T> {
  const fields = new Map<PropertyKey, ComputedRef<unknown>>();
  return new Proxy({} as T, {
    get(_, key) {
      let field = fields.get(key);
      if (!field) fields.set(key, field = steady(() => source()[key as keyof T]));
      return field.value;
    },
  });
}
