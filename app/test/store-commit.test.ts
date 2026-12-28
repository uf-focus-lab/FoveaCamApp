// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// Several documents written as one: after a crash at any write the store holds
// the old set or, once finished, the new one.

import { describe, expect, it } from "vitest";
import { COMMIT_JOURNAL, commitDocs, finishCommit, type CommitDoc, type CommitStore } from "@lib/store-commit";

const OLD = { "lens": { f: 1 }, "eyes/L": { a: 1 }, "rig": { nickname: "rig", drift: 3, baseline: 190 } };
const NEW = { "lens": { f: 2 }, "eyes/L": { a: 2 }, "eyes/R": { a: 2 }, "rig": { nickname: "rig", baseline: 200 } };
const DOCS: CommitDoc[] = [
  { path: ["lens"], value: { f: 2 } },
  { path: ["eyes", "L"], value: { a: 2 } },
  { path: ["eyes", "R"], value: { a: 2 } },
  { path: ["rig"], set: { baseline: 200 }, drop: ["drift"] },
];
/** One write each, with the journal's before and after them. */
const WRITES = DOCS.length + 2;

/** Documents as text, so that nothing is shared with the writer; the process dies at write number `dies`. */
function memoryStore(docs: object = OLD) {
  const files = new Map(Object.entries(docs).map(([path, value]) => [path, JSON.stringify(value)]));
  const store = {
    dies: Infinity,
    order: [] as string[],
    async read<T>(path: string[], fallback: T): Promise<T> {
      const text = files.get(path.join("/"));
      return text === undefined ? fallback : JSON.parse(text);
    },
    async write(path: string[], value: unknown) {
      if (store.order.length >= store.dies) throw new Error("killed");
      store.order.push(path.join("/"));
      files.set(path.join("/"), JSON.stringify(value));
    },
    restart() { store.dies = Infinity; },
    held() {
      const { [COMMIT_JOURNAL.join("/")]: journal, ...held } = Object.fromEntries([...files].map(([path, text]) => [path, JSON.parse(text)]));
      return { journal: journal ?? null, held };
    },
  };
  return store satisfies CommitStore;
}

describe("a commit", () => {
  it("writes the journal, every document, then clears the journal", async () => {
    const store = memoryStore();
    await commitDocs(store, DOCS);
    expect(store.order).toEqual(["commit-journal", "lens", "eyes/L", "eyes/R", "rig", "commit-journal"]);
    expect(store.held()).toEqual({ journal: null, held: NEW });
  });

  it.each(Array.from({ length: WRITES }, (_, dies) => dies))("killed at write %i leaves the old set, or the new one once finished", async dies => {
    const store = memoryStore();
    store.dies = dies;
    await expect(commitDocs(store, DOCS)).rejects.toThrow("killed");
    store.restart();
    await finishCommit(store);
    expect(store.held()).toEqual({ journal: null, held: dies ? NEW : OLD });
  });

  it("is still finished after a crash while it was being finished", async () => {
    for (let again = 0; again < WRITES - 1; again++) {
      const store = memoryStore();
      store.dies = 2;
      await commitDocs(store, DOCS).catch(() => {});
      store.dies = 2 + again;
      await expect(finishCommit(store)).rejects.toThrow("killed");
      store.restart();
      await finishCommit(store);
      expect(store.held()).toEqual({ journal: null, held: NEW });
    }
  });

  it("keeps what others wrote into the same document between the crash and the end", async () => {
    const store = memoryStore();
    store.dies = 1;
    await commitDocs(store, DOCS).catch(() => {});
    store.restart();
    await store.write(["rig"], { ...OLD.rig, nickname: "renamed" });
    await finishCommit(store);
    expect(store.held().held.rig).toEqual({ nickname: "renamed", baseline: 200 });
  });

  it("is not taken for left over by a finish of the same process", async () => {
    const store = memoryStore();
    await Promise.all([commitDocs(store, DOCS), finishCommit(store)]);
    expect(store.order).toHaveLength(WRITES);
  });

  it("does not hold up the next one when it fails", async () => {
    const store = memoryStore();
    store.dies = 0;
    const failed = commitDocs(store, DOCS).finally(() => store.restart());
    const next = commitDocs(store, [{ path: ["lens"], value: { f: 3 } }]);
    await expect(failed).rejects.toThrow("killed");
    await next;
    expect(store.held().held).toEqual({ ...OLD, lens: { f: 3 } });
  });
});

it("a finish with nothing left over writes nothing", async () => {
  const store = memoryStore();
  await finishCommit(store);
  expect(store.order).toEqual([]);
});
