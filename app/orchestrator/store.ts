// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Internal filesystem primitives for store-hub.ts. Do NOT import from sessions/helpers;
// route through store-hub so the cache, write counts, and notifications stay
// authoritative. Same on-disk JSON as the renderer Store (path layout + codec), without
// Vue/ipcRenderer; userData path from FOVEA_DATA_PATH. Writes are atomic (temp + rename)
// and per-file serialized, so rapid edits can't tear a read or lose a read-modify-write.
// spec: docs/spec/orchestration/store.md#store-fs

import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";
import { replacer, reviver } from "@lib/store-codec";

// Resolved LAZILY (per call), not at module eval: MAIN now hosts these fs
// primitives (config-store-main-authority.md) and sets `FOVEA_DATA_PATH` at its
// body top — AFTER this module is imported in main's static graph. A
// module-eval capture would freeze the root to `process.cwd()` before main runs.
// The env is stable for a process's life, so per-call `resolve` costs nothing.
const storeRoot = (): string => resolve(process.env.FOVEA_DATA_PATH ?? process.cwd(), "store");

/** A store directory from validated segments; never outside the store root. */
function dirOf(segments: readonly string[]): string {
  for (const s of segments)
    if (typeof s !== "string" || !s || s === "." || s === ".." || /[/\\\0]/.test(s))
      throw new Error(`Invalid store path segment: ${JSON.stringify(s)}`);
  const root = storeRoot();
  const dir = resolve(root, ...segments);
  if (dir !== root && !dir.startsWith(root + sep)) throw new Error("Store path escapes the store.");
  return dir;
}

function pathOf(segments: string | readonly string[]): string {
  const list = typeof segments === "string" ? [segments] : segments;
  if (list.length === 0) throw new Error("Empty store path.");
  return dirOf(list) + ".json";
}

/** The backing file of a store document. */
export function storeFile(segments: readonly string[]): string {
  return pathOf(segments);
}

type CorruptListener = (file: string, movedTo: string, error: unknown) => void;
const corruptListeners = new Set<CorruptListener>();
/** Called after an unreadable document was moved aside and replaced by its
 *  fallback. */
export function onCorrupt(fn: CorruptListener): () => void {
  corruptListeners.add(fn);
  return () => corruptListeners.delete(fn);
}

// Per-path FIFO so writes/updates to one file never overlap. One failed op does
// not break the chain. Entry count is bounded by the number of distinct files.
const chains = new Map<string, Promise<unknown>>();
function serialize<T>(key: string, op: () => Promise<T>): Promise<T> {
  const run = (chains.get(key) ?? Promise.resolve()).then(op, op);
  chains.set(
    key,
    run.catch(() => {}),
  );
  return run;
}

/** Only a missing file yields the fallback silently. An empty or unparsable
 *  one is moved to `<file>.corrupt-<ts>` first, so the next write cannot
 *  replace the only copy. */
async function readFileAs<T>(path: string, fallback: T): Promise<T> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    throw error;
  }
  try {
    if (text.trim() === "") throw new Error("empty file");
    return JSON.parse(text, reviver) as T;
  } catch (error) {
    const movedTo = `${path}.corrupt-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    await rename(path, movedTo);
    process.stderr.write(`Unreadable store ${path} moved to ${movedTo}: ${error}\n`);
    for (const fn of corruptListeners) fn(path, movedTo, error);
    return fallback;
  }
}

let tmpSeq = 0;
async function atomicWrite(path: string, data: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${tmpSeq++}.tmp`;
  await writeFile(tmp, JSON.stringify(data, replacer, 2));
  await rename(tmp, path); // atomic — readers see the old or new file, never empty
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/** Load a store entry, returning `fallback` when absent or unreadable. */
export function read<T>(segments: string | string[], fallback: T): Promise<T> {
  return readFileAs(pathOf(segments), fallback);
}

/** Replace a store entry (creating parent directories as needed). */
export function write(
  segments: string | string[],
  data: unknown,
): Promise<void> {
  const path = pathOf(segments);
  return serialize(path, () => atomicWrite(path, data));
}

/** Merge a patch into a store entry as a serialized read-modify-write. */
export function update(
  segments: string | string[],
  patch: Record<string, unknown>,
): Promise<void> {
  const path = pathOf(segments);
  return serialize(path, async () => {
    const current = await readFileAs<Record<string, unknown>>(path, {});
    await atomicWrite(path, { ...current, ...patch });
  });
}

/** Delete a store entry (no-op if absent). */
export function clear(segments: string | string[]): Promise<void> {
  const path = pathOf(segments);
  return serialize(path, () => rm(path, { force: true }));
}

/** Remove an owned preference document and every entry beneath its namespace.
 *  The store authority fences and drains its document queues before calling. */
export async function clearNamespace(segments: string[]): Promise<void> {
  await clear(segments);
  await rm(dirOf(segments), { recursive: true, force: true });
}

/** List entry names (without `.json`) under a store directory. */
export async function list(...segments: string[]): Promise<string[]> {
  const dir = dirOf(segments);
  if (!(await isDirectory(dir))) return [];
  const entries = await readdir(dir, { withFileTypes: true });
  return entries.filter((e) => e.isFile() && e.name.endsWith(".json")).map((e) => e.name.slice(0, -5));
}
