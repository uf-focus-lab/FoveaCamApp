// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
//
// One preference document per app: a fixed set of named keys, each read back
// through its normalizer and saved whole, once, 300 ms after the last change.
// What was edited before a read of the document ends holds, field by field; the rest is the document's.

/** One persisted key: how to read it, write it, and clean a stored value. */
export type PersistedKey<T = any> = {
  get(): T;
  set(value: T): void;
  normalize(stored: unknown, current: T): T;
};

export interface PreferenceStore {
  read(path: string[], fallback: object): Promise<unknown>;
  update(path: string[], fields: Record<string, unknown>): Promise<void>;
}

export interface Persisted<K extends string> {
  /** Reads the stored document and takes it, but for what was edited since it was last read or written. */
  load(): Promise<void>;
  /** Loads once more, now that no other process writes the document, and writes from then on. */
  open(): Promise<void>;
  /** Saves these keys, or every key, once the edits pause. */
  save(...keys: K[]): void;
  /** Writes what is still waiting to be saved, once opened. */
  flush(): void;
}

interface StateSession<S> {
  state: S;
  setState<K extends keyof S>(key: K, value: S[K]): void;
  onState(fn: (key: string, value: unknown) => void): unknown;
}

/** Whether two plain values are the same data. */
export const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);

/** `saved`, with each field of `now` that is no longer what it was `before`. */
function withEdits(saved: unknown, before: unknown, now: unknown): unknown {
  if (same(now, before)) return saved;
  if (![saved, before, now].every(value => value && typeof value === "object" && !Array.isArray(value))) return now;
  const [from, was, is] = [saved, before, now] as Record<string, unknown>[];
  return { ...from, ...Object.fromEntries(Object.keys(is).map(key => [key, withEdits(from[key], was[key], is[key])])) };
}

/** Session state keys as persisted keys. */
export function stateKeys<S, K extends keyof S & string>(
  s: StateSession<S>,
  normalize: { [P in K]: (stored: unknown, current: S[P]) => S[P] },
): { [P in K]: PersistedKey<S[P]> } {
  return Object.fromEntries(Object.entries(normalize).map(([key, fn]) => [key, {
    get: () => s.state[key as K],
    set: (value: S[K]) => { if (!same(value, s.state[key as K])) s.setState(key as K, value); },
    normalize: fn,
  }])) as unknown as { [P in K]: PersistedKey<S[P]> };
}

/** Quiet time after the last edit before it is written. */
const SAVE_DELAY_MS = 300;

export function persistKeys<K extends string>(
  store: PreferenceStore,
  path: string[],
  keys: Record<K, PersistedKey>,
  onError: (e: unknown) => void = () => {},
): Persisted<K> {
  const names = Object.keys(keys) as K[];
  /** Each key's value as last read or written, before that as it started. */
  const disk = Object.fromEntries(names.map(key => [key, structuredClone(keys[key].get())])) as Record<string, unknown>;
  const unsaved = new Set<K>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const flush = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    if (!opened || reads || !unsaved.size) return;
    const fields = Object.fromEntries([...unsaved].map(key => [key, keys[key].get()]));
    unsaved.clear();
    Object.assign(disk, structuredClone(fields));
    void store.update(path, fields).catch(onError);
  };
  const save = (...which: K[]) => {
    for (const key of which.length ? which : names) unsaved.add(key);
    if (timer) clearTimeout(timer);
    timer = setTimeout(flush, SAVE_DELAY_MS);
  };
  let opened = false;
  /** Reads under way; nothing is written until they are taken. */
  let reads = 0, loaded = Promise.resolve();
  const apply = (doc: unknown) => {
    const stored = (doc && typeof doc === "object" ? doc : {}) as Record<string, unknown>;
    for (const key of names) {
      if (stored[key] === undefined) continue;
      const now = keys[key].get(), saved = keys[key].normalize(stored[key], now);
      const next = withEdits(saved, disk[key], now);
      if (!same(next, now)) keys[key].set(next);
      disk[key] = structuredClone(saved);
    }
  };
  const load = () => {
    reads++;
    return loaded = loaded.then(() => store.read(path, {})).then(apply).catch(onError).then(() => {
      if (!--reads && !timer) flush();
    });
  };
  const open = () => {
    opened = true;
    return load();
  };
  return { load, open, save, flush };
}

/** Persists session state keys, saving each client edit normalized. */
export function persistState<S, K extends keyof S & string>(
  s: StateSession<S>,
  store: PreferenceStore,
  path: string[],
  normalize: { [P in K]: (stored: unknown, current: S[P]) => S[P] },
): Persisted<K> {
  const keys = stateKeys(s, normalize);
  const persisted = persistKeys(store, path, keys);
  void persisted.load();
  s.onState(key => {
    if (!(key in keys)) return;
    const k = key as K;
    keys[k].set(keys[k].normalize(s.state[k], s.state[k]));
    persisted.save(k);
  });
  return persisted;
}
