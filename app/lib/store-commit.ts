// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Several store documents written as one. The journal holds all of them before
// the first is touched; whoever finds it later writes them again.
// spec: docs/spec/orchestration/store.md#commit

export const COMMIT_JOURNAL = ["commit-journal"];
/** A whole document, or some keys of one whose others stay as they are. */
export type CommitDoc = { path: string[] } & ({ value: unknown } | { set: Record<string, unknown>; drop: string[] });
export interface CommitStore {
  read<T>(path: string[], fallback: T): Promise<T>;
  write(path: string[], value: unknown): Promise<void>;
}

async function valueOf(store: CommitStore, doc: CommitDoc): Promise<unknown> {
  if ("value" in doc) return doc.value;
  const value = { ...await store.read<Record<string, unknown>>(doc.path, {}), ...doc.set };
  for (const key of doc.drop) delete value[key];
  return value;
}

async function carryOut(store: CommitStore, docs: readonly CommitDoc[]): Promise<void> {
  for (const doc of docs) await store.write(doc.path, await valueOf(store, doc));
  await store.write(COMMIT_JOURNAL, null);
}

/** One at a time: a commit found half done by this very process is not left over. */
let turn: Promise<unknown> = Promise.resolve();
function alone(work: () => Promise<void>): Promise<void> {
  const mine = turn.then(work);
  turn = mine.catch(() => {});
  return mine;
}

/** Writes every document, or after a crash before the journal none. */
export function commitDocs(store: CommitStore, docs: readonly CommitDoc[]): Promise<void> {
  return alone(async () => {
    await store.write(COMMIT_JOURNAL, docs);
    await carryOut(store, docs);
  });
}

/** Completes a commit that was cut short. */
export function finishCommit(store: CommitStore): Promise<void> {
  return alone(async () => {
    const left = await store.read<CommitDoc[] | null>(COMMIT_JOURNAL, null);
    if (Array.isArray(left)) await carryOut(store, left);
  });
}
