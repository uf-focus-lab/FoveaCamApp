// Bundle the capture worker entry for soaks that run it in a real thread.

import { build } from "esbuild";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const app = resolve(fileURLToPath(import.meta.url), "..", "..");

export async function buildCaptureWorker(): Promise<string> {
  const outdir = resolve(app, "node_modules", ".cache", "capture-worker-test");
  mkdirSync(outdir, { recursive: true });
  const outfile = resolve(outdir, "capture-worker.mjs");
  await build({
    entryPoints: [resolve(app, "orchestrator/capture-worker.ts")],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    external: ["core", "core/*"],
    alias: { "@lib": resolve(app, "lib"), "@orchestrator": resolve(app, "orchestrator") },
    logLevel: "error",
  });
  return outfile;
}
