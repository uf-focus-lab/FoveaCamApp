// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// A patch names single values of contract state by path, `gains.kp`. The contract's
// defaults say where a path ends: at anything but an object with fields.
// spec: docs/spec/orchestration/orchestrator-protocol.md#patch

type Single = string | number | boolean | null | undefined | readonly unknown[];

/** Every path of `S` that ends at a single value. A field that can be null is one value. */
export type StatePath<S> = string extends keyof S ? string : {
  [K in keyof S & string]: S[K] extends Single ? K : null extends S[K] ? K : `${K}.${StatePath<S[K]>}`;
}[keyof S & string];

export type ValueAt<S, P> = P extends `${infer K}.${infer Rest}`
  ? K extends keyof S ? ValueAt<S[K], Rest> : unknown
  : P extends keyof S ? S[P] : unknown;

export type PatchSet<S> = { [P in StatePath<S>]?: ValueAt<S, P> };

/** `set` holds what is in force: the paths asked for and those the session changed with them. */
export type PatchAnswer = { rev: number; set: Record<string, unknown> };

type Fields = Record<string, unknown>;
const hasFields = (value: unknown): value is Fields =>
  !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length > 0;

/** A field the defaults lack, inside an object they have, is left to the state's type. */
export function namesOneValue(defaults: unknown, path: string): boolean {
  const keys = path.split("."), last = keys.pop()!;
  let at = defaults;
  for (const key of keys) {
    if (!hasFields(at) || !Object.hasOwn(at, key)) return false;
    at = at[key];
  }
  return hasFields(at) && (Object.hasOwn(at, last) ? !hasFields(at[last]) : keys.length > 0);
}

/** `value`, found at `path`, as a patch: each single value by its path. */
export function pathsOf(defaults: unknown, value: unknown, path = ""): [path: string, value: unknown][] {
  if (!hasFields(defaults) || !hasFields(value)) return [[path, value]];
  return Object.entries(value).flatMap(([key, field]) => pathsOf(defaults[key], field, path ? `${path}.${key}` : key));
}

export const valueAt = (state: unknown, path: string): unknown =>
  path.split(".").reduce<unknown>((at, key) => (at as Fields | null | undefined)?.[key], state);

/** A copy of `state` with `value` at `path`; what it does not touch keeps its identity. */
export function withValue<S>(state: S, path: string, value: unknown): S {
  const [key, ...rest] = path.split(".");
  const next = rest.length ? withValue((state as Fields)[key!], rest.join("."), value) : value;
  return { ...state, [key!]: next };
}

export const sameValue = (a: unknown, b: unknown): boolean =>
  Object.is(a, b) || JSON.stringify(a) === JSON.stringify(b);
