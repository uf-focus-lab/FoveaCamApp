#!/usr/bin/env node
// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// The gate, for a developer's machine and for CI: node scripts/gate.mjs TIER... [options]
//   commit   boundaries, spacing, types, unit tests
//   native   the core and host builds and their tests; only when the native code changed,
//            and every scenario of motion-virtual when the motion code did; off CI, every app
//            opens on synthetic cameras whatever changed
//   nightly  both, with the tests of the scripts and every core test, wall-clock ones too, in three rounds
//   --base REF      what "changed" is measured against: the parent branch (origin/master)
//   --only A,B  --skip A,B     by stage name;  --rounds N  of the nightly core tests
// Exit: 0 every chosen stage passed; 1 one failed; 2 not started, a lock is held;
// 3 nothing was run, which is not a pass. Logs: .dist/gate/STAGE.log; on CI, the console.

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { loadavg } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { MOTION, NATIVE } from "./gate-paths.mjs";

const ROOT = resolve(import.meta.dirname, ".."), APP = join(ROOT, "app"), CORE = join(ROOT, "core");
const HOST = join(ROOT, "test/build"), SIMULATOR = join(HOST, "fovea-fw-sim");
const LOGS = join(ROOT, ".dist/gate");
const TIERS = ["commit", "native", "nightly"];

const { values: options, positionals: asked } = parseArgs({ allowPositionals: true, options: {
  base: { type: "string", default: "origin/master" }, only: { type: "string" }, skip: { type: "string", default: "" }, rounds: { type: "string", default: "3" } } });
if (!asked.length || asked.some((tier) => !TIERS.includes(tier))) throw new Error(`Name a tier: ${TIERS.join(", ")}`);
const rounds = Number(options.rounds);
if (!Number.isInteger(rounds) || rounds < 1) throw new Error(`--rounds ${options.rounds}: a whole number from 1`);
const nightly = asked.includes("nightly"), tiers = nightly ? TIERS : asked;

const node = (...args) => [process.execPath, ...args];
const vitest = (...args) => ({ cwd: APP, run: node(join(ROOT, "node_modules/vitest/vitest.mjs"), "run", ...args) });
const hostBuild = (...args) => ["sh", "-c", ["cmake -S test -B test/build && cmake --build test/build -j 8", ...args].join(" ")];
const SHADERS = "test/surface-gl.test.ts";
/** Never --rig: the gate opens no device. */
const coreTests = (fast) => ({ cwd: CORE, run: node("test/run.mjs"), env: { CI_FAST: fast ? "1" : "0" } });

/** In order. Those that build come first and end before anything is timed; the rest need what they made. */
const STAGES = [
  { name: "core-build", tier: "native", builds: true, cwd: CORE, run: node("scripts/make.cjs", "build") },
  { name: "simulator", tier: "native", builds: true, run: hostBuild("--target fovea-fw-sim") },
  { name: "host-build", tier: "native", builds: true, run: hostBuild() },
  { name: "firmware-build", tier: "native", builds: true, cwd: join(ROOT, "firmware"), run: ["pio", "run", "-e", "teensy40"] },
  { name: "symbols", tier: "native", check: unresolved },
  { name: "boundaries", tier: "commit", run: node("scripts/check-boundaries.mjs") },
  { name: "spacing", tier: "commit", run: node("scripts/check-spacing.mjs") },
  { name: "contracts", tier: "commit", run: node("app/scripts/generate-agent-contracts.mjs") },
  { name: "types", tier: "commit", cwd: APP, run: node(join(ROOT, "node_modules/vue-tsc/bin/vue-tsc.js"), "--noEmit") },
  { name: "unit", tier: "commit", ...vitest("--exclude", SHADERS) },
  { name: "shaders", tier: "commit", ...vitest(SHADERS), needs: graphics },
  { name: "pyfcap", tier: "commit", cwd: join(ROOT, "pyfcap"), run: ["python3", "-m", "pytest"], needs: python("pytest", "mcap", "numpy") },
  { name: "scripts", tier: "nightly", run: ["python3", "-m", "unittest", "discover", "-s", "scripts"], env: { NODE: process.execPath }, needs: python("cv2", "numpy") },
  { name: "host-tests", tier: "native", run: ["ctest", "--test-dir", HOST, "--no-tests=error", "--output-on-failure", "-j", "4", "-E", "^motion-virtual$"] },
  { name: "motion-virtual", tier: "native", run: [join(HOST, "motion-virtual"), "--once"], needs: motionUnchanged },
  { name: "every-app-opens", tier: "native", always: true, cwd: APP, run: node(join(ROOT, "acceptance/run.mjs"), "every-app-opens"), env: { FOVEA_BACKGROUND: "1" }, needs: display },
  ...(nightly ? [] : [{ name: "core-tests", tier: "native", ...coreTests(true) }]),
  ...Array.from({ length: rounds }, (_, i) => ({ name: `core-tests-${i + 1}`, tier: "nightly", ...coreTests(false) })),
];

/** Why a stage in Python cannot run here, or nothing. CI installs what it needs. */
function python(...modules) {
  return () => {
    if (!process.env.CI && spawnSync("python3", ["-c", `import ${modules}`]).status !== 0) return `python3 lacks one of ${modules.join(", ")} here; CI runs it`;
  };
}

function display() {
  if (process.env.CI) return "a runner has no display";
}

function graphics() {
  if (process.env.CI) return "a runner has no graphics processor";
}

/** What dynamic_lookup lets through the link: AGENTS.md, Native builds. */
function unresolved() {
  const bin = join(CORE, "dist/.bin");
  const addons = readdirSync(bin).filter((file) => file.endsWith(".node"));
  const found = addons.flatMap((file) => execFileSync("nm", ["-u", "-C", join(bin, file)], { encoding: "utf8", maxBuffer: 1 << 26 })
    .split("\n").filter((line) => / convert<|Motion::/.test(line)).map((line) => `${file}: ${line.trim()}`));
  if (!addons.length || found.length) throw new Error(found.join("\n") || "no addon is built");
}

/** Why the native tier has nothing to test, or null. An unknown base counts as a change; CI starts with nothing built. */
function nativeUnchanged() {
  return process.env.CI ? null : unchangedSince(NATIVE);
}

/** Why the full motion-virtual stays out, or null. */
function motionUnchanged() {
  if (process.env.CI) return "minutes of every core, left to a developer's machine";
  return nightly || only || !unchangedSince(MOTION) ? null : `no motion change since ${options.base}`;
}

function unchangedSince(paths) {
  const git = (...args) => execFileSync("git", args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  try {
    const base = git("merge-base", "HEAD", options.base);
    if (git("diff", "--name-only", base, "--", ...paths) || git("ls-files", "--others", "--exclude-standard", "--", ...paths)) return null;
    return base === git("rev-parse", "HEAD") ? `${options.base} already holds this commit: name the parent branch with --base`
      : `no native change since ${options.base}`;
  } catch {
    return null;
  }
}

// Locks that every worktree on the machine shares: "build" while compiling, "quiet" for the whole gate.
const TOKEN = `gate-${process.pid}`, held = new Set();
const lockPath = (name) => join(process.env.FOVEA_LOCK_DIR ?? (process.platform === "darwin" ? "/private/tmp" : "/tmp"), `fovea-${name}.lock`);
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; } };
function take(name) {
  const path = lockPath(name);
  try {
    mkdirSync(path);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    // Only a gate's token says whose lock it is by process id.
    const tokens = readdirSync(path), pid = Number(/^gate-(\d+)$/.exec(tokens.join())?.[1]);
    if (!pid || alive(pid) || !takeOver(path, tokens[0])) {
      console.error(`Not started: ${path} is held by ${tokens.join(", ") || "someone unnamed"}${pid ? alive(pid) ? ", which is running" : ", which has ended" : ""}`);
      process.exit(2);
    }
    console.error(`!!! ${path}: its holder ${tokens[0]} has ended without giving it back. Taken over.`);
  }
  held.add(name);
  writeFileSync(join(path, TOKEN), "");
}
/** Whether this gate, and no other that saw the same dead holder, now has the lock. */
function takeOver(path, token) {
  try {
    unlinkSync(join(path, token));
    rmdirSync(path);
    mkdirSync(path);
    return true;
  } catch {
    return false;
  }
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
for (const name of [...(only || []), ...skip]) {
  const stage = STAGES.find((stage) => stage.name === name);
  if (!stage) throw new Error(`No stage ${name}: ${STAGES.map((stage) => stage.name).join(", ")}`);
  if (only?.includes(name) && !tiers.includes(stage.tier)) throw new Error(`--only ${name}: a stage of the ${stage.tier} tier, which was not asked for`);
}
const unchanged = nativeUnchanged();
/** Why a stage stays out, or nothing. */
const reason = ({ name, tier, needs, always }) =>
  !tiers.includes(tier) ? `${tier} tier${tier === "native" && !unchanged ? ", not asked for though its code changed" : ""}` : only && !only.includes(name) ? "--only" : skip.includes(name) ? "--skip"
    : tier === "native" && !always && !nightly && !only && unchanged || needs?.();
const leftOut = new Map(STAGES.map((stage) => [stage.name, reason(stage)]).filter(([, why]) => why));
const stages = STAGES.filter(({ name }) => !leftOut.has(name));
const skipped = () => {
  const byReason = Map.groupBy(leftOut.entries(), ([, why]) => why);
  return [...byReason].map(([why, entries]) => `${entries.map(([name]) => name).join(", ")} (${why})`).join("; ");
};
if (!stages.length) {
  console.log(`NOTHING RUN, so nothing is known to pass. Skipped: ${skipped()}`);
  process.exit(3);
}
if (!existsSync(join(CORE, "dist/.bin")) && !stages.some(({ name }) => name === "core-build") && stages.some(({ cwd }) => cwd === APP || cwd === CORE))
  throw new Error("The core is not built: cd core && node scripts/make.cjs build");

mkdirSync(LOGS, { recursive: true });
take("quiet");
if (stages.some(({ builds }) => builds)) take("build");
const began = Date.now(), run = [], failed = [];
console.log(`gate ${asked.join(" ")}  ${new Date().toTimeString().slice(0, 8)}  load ${load()}`);
for (const [index, stage] of stages.entries()) {
  if (!stages.slice(index).some(({ builds }) => builds)) release("build");
  const at = Date.now(), ok = await fly(stage);
  run.push(stage.name);
  console.log(`${ok ? "ok  " : "FAIL"} ${stage.name.padEnd(16)} ${((Date.now() - at) / 1000).toFixed(1).padStart(7)} s  load ${load()}`);
  if (!ok) failed.push(stage.name);
  if (!ok && stage.builds) break;
}
const left = spawnSync("pgrep", ["-fl", SIMULATOR], { encoding: "utf8" }).stdout?.trim();
if (left) { failed.push("left running"); console.log(`left running:\n${left}`); }
for (const { name } of stages) if (!run.includes(name)) leftOut.set(name, "a build failed");
console.log(`${((Date.now() - began) / 60_000).toFixed(1)} min  load ${load()}`);
console.log(`${failed.length ? `FAILED: ${failed.join(", ")}` : "passed"}. Run: ${run.join(", ")}. Skipped: ${skipped() || "none"}`);
process.exitCode = failed.length ? 1 : 0;
