// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
//
// One preference document per app: a fixed set of named keys, each read back
// through its normalizer and saved whole, once, 300 ms after the last change.
// A key edited before the document loads keeps the edit.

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
  /** Applies the stored document; the first call reads it, later calls share that read. */
  load(): Promise<void>;
  /** Saves these keys, or every key, once the edits pause. */
  save(...keys: K[]): void;
  /** Writes what is still waiting to be saved. */
  flush(): void;
}

interface StateSession<S> {
  state: S;
  setState<K extends keyof S>(key: K, value: S[K]): void;
  onState(fn: (key: string, value: unknown) => void): unknown;
}

/** Whether two plain values are the same data. */
export const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);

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
  const edited = new Set<K>();
  const names = Object.keys(keys) as K[];
  const unsaved = new Set<K>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const flush = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    if (!unsaved.size) return;
    const fields = Object.fromEntries([...unsaved].map(key => [key, keys[key].get()]));
    unsaved.clear();
    void store.update(path, fields).catch(onError);
  };
  const save = (...which: K[]) => {
    for (const key of which.length ? which : names) {
      edited.add(key);
      unsaved.add(key);
    }
    if (timer) clearTimeout(timer);
    timer = setTimeout(flush, SAVE_DELAY_MS);
  };
  let loaded: Promise<void> | null = null;
  const apply = (doc: unknown) => {
    const stored = (doc && typeof doc === "object" ? doc : {}) as Record<string, unknown>;
    for (const key of names) {
      if (edited.has(key) || stored[key] === undefined) continue;
      keys[key].set(keys[key].normalize(stored[key], keys[key].get()));
    }
  };
  return { load: () => loaded ??= store.read(path, {}).then(apply, onError), save, flush };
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
