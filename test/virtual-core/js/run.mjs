// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// node run.mjs <core test.ts>: runs the test as it is on the virtual core.
// TRACE=<file> writes the wire and the DACs; the last line holds their digest.
// spec: docs/spec/orchestration/virtual-core.md
import { createHash } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import Module, { registerHooks } from "node:module";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = new URL("./", import.meta.url).href;
const SUPPORT = new URL("../../../core/test/support/", import.meta.url).href;
const REPLACED = new Set(["sim.ts", "host-stall.ts", "motion-controller.ts"]);
const ADDON = fileURLToPath(new URL(`../../../core/dist/.bin/virtual-node-${process.versions.node}-${process.arch}.node`, import.meta.url));
if (!existsSync(ADDON)) {
  console.error(`The virtual core is not built (${ADDON}). In core/, run: node scripts/make.cjs virtual`);
  process.exit(1);
}

const loadAddon = Module._extensions[".node"];
Module._extensions[".node"] = (module, file) => loadAddon(module, /\.bin\/node-[^/]*(?<!-shm-reader)\.node$/.test(file) ? ADDON : file);
registerHooks({
  resolve(specifier, context, next) {
    const found = next(specifier, context);
    const name = found.url.startsWith(SUPPORT) ? found.url.slice(SUPPORT.length) : "";
    return REPLACED.has(name) && !context.parentURL?.startsWith(HERE) ? { ...found, url: HERE + name } : found;
  },
});

const wallMs = performance.now.bind(performance), startMs = wallMs();
const { start, stop, world } = await import("./clock.mjs");
const { steadyNowNs } = await import("core");
const startNs = steadyNowNs();
process.on("exit", (code) => {
  if (!code && steadyNowNs() === startNs) {
    console.error("No virtual time went by: the test did its work in another process, or none.");
    process.exitCode = 1;
  }
  const trace = world.trace();
  if (process.env.TRACE) writeFileSync(process.env.TRACE, trace);
  console.log(`virtual core: ${(Number(steadyNowNs() - startNs) / 1e9).toFixed(3)} s, trace ${createHash("sha256").update(trace).digest("hex").slice(0, 16)}`);
  console.error(`${((wallMs() - startMs) / 1000).toFixed(1)} s of real time`);
});
start();
await import(pathToFileURL(process.argv[2]).href);
stop();
