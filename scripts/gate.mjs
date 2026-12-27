#!/usr/bin/env node
// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// The gate, for a developer's machine and for CI: node scripts/gate.mjs TIER... [options]
//   commit   boundaries, types, unit tests, every app opens
//   native   the core and host builds and their tests; only when the native code changed
//   nightly  both, with the soaks and every core test, wall-clock ones too, in three rounds
//   --base REF      what "changed" is measured against (origin/master)
//   --only A,B  --skip A,B     by stage name;  --rounds N  of the nightly core tests
// Logs: .dist/gate/STAGE.log. On CI they go to the console.

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { loadavg } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const ROOT = resolve(import.meta.dirname, ".."), APP = join(ROOT, "app"), CORE = join(ROOT, "core");
const HOST = join(ROOT, "test/build"), SIMULATOR = join(HOST, "fovea-fw-sim");
const LOGS = join(ROOT, ".dist/gate"), NATIVE = ["core", "lib", "firmware", "test"];
const TIERS = ["commit", "native", "nightly"];

const { values: options, positionals: asked } = parseArgs({ allowPositionals: true, options: {
  base: { type: "string", default: "origin/master" }, only: { type: "string" }, skip: { type: "string", default: "" }, rounds: { type: "string", default: "3" } } });
if (!asked.length || asked.some((tier) => !TIERS.includes(tier))) throw new Error(`Name a tier: ${TIERS.join(", ")}`);
const nightly = asked.includes("nightly"), tiers = nightly ? TIERS : asked;

const node = (...args) => [process.execPath, ...args];
const vitest = (...args) => ({ cwd: APP, run: node(join(ROOT, "node_modules/vitest/vitest.mjs"), "run", ...args) });
const hostBuild = (...args) => ["sh", "-c", ["cmake -S test -B test/build && cmake --build test/build -j 8", ...args].join(" ")];
const OPENS = "test/every-app-opens.test.ts";
/** Never --rig: the gate opens no device. */
const coreTests = (fast) => ({ cwd: CORE, run: node("test/run.mjs"), env: { CI_FAST: fast ? "1" : "0" } });

/** In order. Those that build come first and end before anything is timed; the rest need what they made. */
const STAGES = [
  { name: "core-build", tier: "native", builds: true, cwd: CORE, run: node("scripts/make.cjs", "build") },
  { name: "simulator", tier: "commit", builds: true, run: hostBuild("--target fovea-fw-sim") },
  { name: "host-build", tier: "native", builds: true, run: hostBuild() },
  { name: "symbols", tier: "native", check: unresolved },
  { name: "boundaries", tier: "commit", run: node("scripts/check-boundaries.mjs") },
  { name: "contracts", tier: "commit", run: node("app/scripts/generate-agent-contracts.mjs") },
  { name: "types", tier: "commit", cwd: APP, run: node(join(ROOT, "node_modules/vue-tsc/bin/vue-tsc.js"), "--noEmit") },
  { name: "unit", tier: "commit", ...vitest("--exclude", OPENS) },
  { name: "apps-open", tier: "commit", ...vitest(OPENS) },
  { name: "host-tests", tier: "native", run: ["ctest", "--test-dir", HOST, "--output-on-failure", "-j", "4", "-E", "^motion-virtual$"] },
  { name: "motion-virtual", tier: "native", run: [join(HOST, "motion-virtual")] },
  ...(nightly ? [] : [{ name: "core-tests", tier: "native", ...coreTests(true) }]),
  ...Array.from({ length: Number(options.rounds) }, (_, i) => ({ name: `core-tests-${i + 1}`, tier: "nightly", ...coreTests(false) })),
  { name: "soaks", tier: "nightly", ...vitest("-c", "vitest.soak.config.ts") },
];

/** What dynamic_lookup lets through the link: AGENTS.md, Native builds. */
function unresolved() {
  const bin = join(CORE, "dist/.bin");
  const addons = readdirSync(bin).filter((file) => file.endsWith(".node"));
  const found = addons.flatMap((file) => execFileSync("nm", ["-u", "-C", join(bin, file)], { encoding: "utf8", maxBuffer: 1 << 26 })
    .split("\n").filter((line) => / convert<|Motion::/.test(line)).map((line) => `${file}: ${line.trim()}`));
  if (!addons.length || found.length) throw new Error(found.join("\n") || "no addon is built");
}

/** Whether the native code differs from the merge base. An unknown base counts as different; CI starts with nothing built. */
function nativeChanged() {
  if (process.env.CI) return true;
  const git = (...args) => execFileSync("git", args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  try {
    const base = git("merge-base", "HEAD", options.base);
    return git("diff", "--name-only", base, "--", ...NATIVE) !== "" || git("ls-files", "--others", "--exclude-standard", "--", ...NATIVE) !== "";
  } catch {
    return true;
  }
}

// Locks that every worktree on the machine shares: "build" while compiling, "quiet" for the whole gate.
const TOKEN = `gate-${process.pid}`, held = new Set();
const lockPath = (name) => join(process.platform === "darwin" ? "/private/tmp" : "/tmp", `fovea-${name}.lock`);
function take(name) {
  try {
    mkdirSync(lockPath(name));
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    console.error(`Not started: ${lockPath(name)} is held by ${readdirSync(lockPath(name)).join(", ") || "someone unnamed"}`);
    process.exit(2);
  }
  held.add(name);
  writeFileSync(join(lockPath(name), TOKEN), "");
}
function release(...names) {
  for (const name of names) if (held.delete(name)) {
    unlinkSync(join(lockPath(name), TOKEN));
    rmdirSync(lockPath(name));
  }
}

let child;
const stopChild = () => { try { process.kill(-child.pid, "SIGKILL"); } catch { /* the group is gone */ } };
process.on("exit", () => { if (child) stopChild(); release(...held); });
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => process.exit(130));

/** One stage in its own process group, so what it started ends with it. */
async function fly({ name, run, cwd = ROOT, env, check }) {
  if (check) try { check(); return true; } catch (error) { console.log(error.message); return false; }
  const log = join(LOGS, `${name}.log`), out = process.env.CI ? "inherit" : openSync(log, "w");
  child = spawn(run[0], run.slice(1), { cwd, env: { ...process.env, FOVEA_FW_SIM: SIMULATOR, ...env }, stdio: ["ignore", out, out], detached: true });
  const code = await new Promise((done) => child.on("exit", done).on("error", (error) => { console.log(error.message); done(1); }));
  stopChild();
  if (code !== 0 && !process.env.CI) console.log(readFileSync(log, "utf8").split("\n").slice(-40).join("\n"));
  return code === 0;
}

const load = () => loadavg().map((value) => value.toFixed(2)).join(" ");
const list = (text) => text.split(",").filter(Boolean);
const only = options.only && list(options.only), skip = list(options.skip);
for (const name of [...(only || []), ...skip])
  if (!STAGES.some((stage) => stage.name === name)) throw new Error(`No stage ${name}: ${STAGES.map((stage) => stage.name).join(", ")}`);
const changed = nativeChanged();
const stages = STAGES.filter(({ name, tier }) => tiers.includes(tier) && !skip.includes(name)
  && (only ? only.includes(name) : tier !== "native" || nightly || changed));
if (asked.includes("native") && !changed && !only) console.log(`native: nothing changed in ${NATIVE.join(", ")} since ${options.base}`);
if (!existsSync(join(CORE, "dist/.bin")) && !stages.some(({ name }) => name === "core-build") && stages.some(({ cwd }) => cwd))
  throw new Error("The core is not built: cd core && node scripts/make.cjs build");

mkdirSync(LOGS, { recursive: true });
take("quiet");
if (stages.some(({ builds }) => builds)) take("build");
const began = Date.now(), failed = [];
console.log(`gate ${asked.join(" ")}  ${new Date().toTimeString().slice(0, 8)}  load ${load()}`);
for (const [index, stage] of stages.entries()) {
  if (!stages.slice(index).some(({ builds }) => builds)) release("build");
  const at = Date.now(), ok = await fly(stage);
  console.log(`${ok ? "ok  " : "FAIL"} ${stage.name.padEnd(16)} ${((Date.now() - at) / 1000).toFixed(1).padStart(7)} s  load ${load()}`);
  if (!ok) failed.push(stage.name);
  if (!ok && stage.builds) break;
}
const left = spawnSync("pgrep", ["-fl", SIMULATOR], { encoding: "utf8" }).stdout?.trim();
if (left) { failed.push("left running"); console.log(`left running:\n${left}`); }
console.log(`${failed.length ? `FAILED: ${failed.join(", ")}` : "passed"}  ${((Date.now() - began) / 60_000).toFixed(1)} min  load ${load()}`);
if (changed && !tiers.includes("native")) console.log(`The native code differs from ${options.base}: run the native tier too.`);
process.exitCode = failed.length ? 1 : 0;
