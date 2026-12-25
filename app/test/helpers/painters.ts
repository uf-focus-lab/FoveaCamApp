// Threads that paint the pictures of a simulated rig, and the run's own solver thread.

import { build } from "esbuild";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import type { Painter } from "./simulated-rig";

const app = resolve(fileURLToPath(import.meta.url), "..", "..", "..");

export async function buildWorker(entry: string): Promise<string> {
  const outdir = resolve(app, "node_modules", ".cache", "rig-capture-test"), outfile = resolve(outdir, entry.replace(/.*\//, "").replace(/\.ts$/, ".mjs"));
  mkdirSync(outdir, { recursive: true });
  await build({
    entryPoints: [resolve(app, entry)], outfile, bundle: true, platform: "node", format: "esm", external: ["core", "core/*"], logLevel: "error",
    alias: { "@lib": resolve(app, "lib"), "@orchestrator": resolve(app, "orchestrator"), "@modules": resolve(app, "modules"), "@src": resolve(app, "src") },
  });
  return outfile;
}

export async function painters(threads: number): Promise<{ painter: Painter; close(): Promise<unknown> }> {
  const file = await buildWorker("test/helpers/painter-worker.ts"), waiting = new Map<number, { resolve(v: never): void; reject(e: Error): void }>();
  const pool = Array.from({ length: threads }, () => {
    const thread = new Worker(file);
    thread.on("message", ({ id, found, error }) => {
      const asked = waiting.get(id)!;
      waiting.delete(id);
      if (error) asked.reject(new Error(error));
      else asked.resolve(found as never);
    });
    thread.on("error", error => { for (const { reject } of waiting.values()) reject(error); });
    return thread;
  });
  let last = 0;
  return {
    painter: job => new Promise((resolve, reject) => {
      waiting.set(++last, { resolve, reject });
      pool[last % threads]!.postMessage({ id: last, job });
    }),
    close: () => Promise.all(pool.map(thread => thread.terminate())),
  };
}
