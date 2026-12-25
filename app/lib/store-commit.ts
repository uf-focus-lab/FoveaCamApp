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
export type CommitDoc = { path: string[]; value: unknown };
export interface CommitStore {
  read<T>(path: string[], fallback: T): Promise<T>;
  write(path: string[], value: unknown): Promise<void>;
}

async function carryOut(store: CommitStore, docs: readonly CommitDoc[]): Promise<void> {
  for (const { path, value } of docs) await store.write(path, value);
  await store.write(COMMIT_JOURNAL, null);
}

/** Writes every document, or after a crash before the journal none. */
export async function commitDocs(store: CommitStore, docs: readonly CommitDoc[]): Promise<void> {
  await store.write(COMMIT_JOURNAL, docs);
  await carryOut(store, docs);
}

/** Completes a commit that was cut short. */
export async function finishCommit(store: CommitStore): Promise<void> {
  const left = await store.read<CommitDoc[] | null>(COMMIT_JOURNAL, null);
  if (Array.isArray(left)) await carryOut(store, left);
}
