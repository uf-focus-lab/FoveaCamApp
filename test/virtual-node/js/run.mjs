// node run.mjs <core test.ts>: runs the test as it is on the virtual world.
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import Module, { registerHooks } from "node:module";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = new URL("./", import.meta.url).href;
const SUPPORT = new URL("../../../core/test/support/", import.meta.url).href;
const REPLACED = new Set(["sim.ts", "host-stall.ts", "motion-controller.ts"]);
const ADDON = fileURLToPath(new URL("../build/Release/core_virtual.node", import.meta.url));

const loadAddon = Module._extensions[".node"];
Module._extensions[".node"] = (module, file) => loadAddon(module, /\.bin\/node-[^/]*\.node$/.test(file) ? ADDON : file);
registerHooks({
  resolve(specifier, context, next) {
    const found = next(specifier, context);
    const name = found.url.startsWith(SUPPORT) ? found.url.slice(SUPPORT.length) : "";
    return REPLACED.has(name) && !context.parentURL?.startsWith(HERE) ? { ...found, url: HERE + name } : found;
  },
});

const wall = performance.now.bind(performance), startMs = wall();
const clock = await import("./clock.mjs");
process.on("exit", () => {
  const trace = clock.world.trace();
  if (process.env.TRACE) writeFileSync(process.env.TRACE, trace);
  console.error(`${(clock.world.nowMs() / 1000 - 1000).toFixed(3)} virtual s in ${((wall() - startMs) / 1000).toFixed(1)} s, trace ${trace.length} bytes ${createHash("sha256").update(trace).digest("hex").slice(0, 16)}`);
});
await import(pathToFileURL(process.argv[2]).href);
clock.stop();
