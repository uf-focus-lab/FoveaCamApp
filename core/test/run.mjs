#!/usr/bin/env node
// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Tiny runner for the numbered core integration tests (see README.md). Modern
// Node strips TypeScript types natively (node >= 23.6 / `process.features.
// typescript`), so each test is just `node <file>.ts` — the `#!npx ts-node`
// shebangs on the files are stale and unused.
//
//   node test/run.mjs            run every HARDWARE-FREE test, sequentially,
//                                and report every failure at the end.
//   node test/run.mjs 07         run the test(s) whose number/name matches
//                                `07` (here `07-regression.ts`). A bare number
//                                that matches several files (01, 10, 11) runs
//                                all of them; pass more of the name to narrow
//                                (e.g. `01-frame`).
//   node test/run.mjs 07 12      every test that any of the names matches.
//   node test/run.mjs all        same as no argument.
//
// A test that needs the physical rig declares it in its header with a
// `// rig: <what it needs>` line. It opens real devices, so it runs only with
// --rig: without it a sweep skips it, and naming it is refused. A test that
// runs longer than the default timeout declares `// timeout-s: <seconds>`. One
// that runs in virtual time declares `// virtual` and needs `node scripts/make.cjs
// virtual` besides (docs/spec/orchestration/virtual-core.md).
//
// With CI_FAST=1 the sweep also skips the tests that scripts/ci-skip.json
// lists, and prints each with its reason. Nothing else reads that list to skip.
//
// It NEVER builds core — build first with `cd core && make build`.

import { readFileSync, readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const DIR = dirname(fileURLToPath(import.meta.url));

const PER_TEST_TIMEOUT_MS = 180_000;

const all = readdirSync(DIR)
  .filter((f) => /^\d.*\.ts$/.test(f))
  .sort();
const stem = (f) => f.replace(/\.ts$/, "");
const HEADER_LINES = 20;
const rigNeed = (f) =>
  readFileSync(join(DIR, f), "utf8")
    .split("\n", HEADER_LINES)
    .map((line) => /^\/\/ rig: (.+)$/.exec(line)?.[1])
    .find(Boolean);

const headerOf = (f) => {
  const lines = readFileSync(join(DIR, f), "utf8").split("\n");
  const end = lines.findIndex((line) => !line.startsWith("//"));
  return end < 0 ? lines : lines.slice(0, end);
};
const timeoutOf = (f) => {
  const seconds = headerOf(f)
    .map((line) => /^\/\/ timeout-s: (\d+)$/.exec(line)?.[1])
    .find(Boolean);
  return seconds ? Number(seconds) * 1000 : PER_TEST_TIMEOUT_MS;
};

const VIRTUAL = join(DIR, "../../test/virtual-core/js/run.mjs");
const isVirtual = (f) => headerOf(f).includes("// virtual");

/** The exit code of a real-time test that failed while the host withheld the processor (support/host-stall.ts). */
const HOST_BUSY = 75, FLIGHTS = 6;

function run(file) {
  process.stdout.write(`\n\x1b[1m▶ ${file}\x1b[0m\n`);
  let r;
  for (let flight = 1; flight <= FLIGHTS && (!r || r.status === HOST_BUSY); flight++) {
    if (flight > 1) process.stdout.write(`\x1b[33m↻ ${file}: flight ${flight} of ${FLIGHTS}\x1b[0m\n`);
    r = spawnSync(process.execPath, [...(isVirtual(file) ? [VIRTUAL] : []), join(DIR, file), ...(rigNeed(file) ? ["--rig"] : [])], {
      stdio: "inherit",
      timeout: timeoutOf(file),
    });
  }
  const ok = r.status === 0 && !r.error;
  const why = r.error ? r.error.code || r.error.message : r.status === HOST_BUSY ? `the host was too busy ${FLIGHTS} times` : `exit ${r.status}`;
  process.stdout.write(
    ok ? `\x1b[32m✓ ${file}\x1b[0m\n` : `\x1b[31m✗ ${file} (${why})\x1b[0m\n`,
  );
  return ok;
}

function matchesFor(arg) {
  const exact = all.filter((f) => stem(f) === arg);
  if (exact.length) return exact;
  const prefix = all.filter((f) => f.startsWith(arg + "-") || stem(f).startsWith(arg));
  if (prefix.length) return prefix;
  return all.filter((f) => f.includes(arg));
}

/** This folder's tests that the fast CI gate leaves to the full run, each with its reason. */
function ciSkips() {
  const { skip } = JSON.parse(readFileSync(join(DIR, "../../scripts/ci-skip.json"), "utf8"));
  const skips = new Map(Object.entries(skip).flatMap(([reason, files]) =>
    files.filter((f) => f.startsWith("core/test/")).map((f) => [f.slice("core/test/".length), reason])));
  const gone = [...skips.keys()].filter((f) => !all.includes(f));
  if (gone.length) throw new Error(`scripts/ci-skip.json lists tests that do not exist: ${gone.join(", ")}`);
  return skips;
}

const args = process.argv.slice(2);
const onRig = args.includes("--rig");
const names = args.filter((a) => a !== "--rig");

if (names.length && !names.includes("all")) {
  const unmatched = names.filter((name) => !matchesFor(name).length);
  if (unmatched.length) {
    console.error(`No test matches ${unmatched.map((name) => `"${name}"`).join(", ")}. Available:`);
    for (const f of all) console.error(`  ${stem(f)}`);
    process.exit(2);
  }
  const targets = all.filter((f) => names.some((name) => matchesFor(name).includes(f)));
  const refused = onRig ? [] : targets.filter(rigNeed);
  if (refused.length) {
    for (const f of refused) console.error(`${f} opens real devices (${rigNeed(f)}).`);
    console.error("Nothing was run. Pass --rig to run it on the rig.");
    process.exit(2);
  }
  let failed = false;
  for (const f of targets) if (!run(f)) failed = true;
  process.exit(failed ? 1 : 0);
}

const rig = onRig ? [] : all.filter((f) => rigNeed(f));
const skips = process.env.CI_FAST === "1" ? ciSkips() : new Map();
const free = all.filter((f) => !rig.includes(f) && !skips.has(f));
for (const [f, reason] of skips) console.log(`- ${f} skipped (CI_FAST): ${reason}`);
console.log(
  `Running ${free.length} tests (${onRig ? "the rig's included" : `skipping ${rig.length} rig tests`}). Build core first if you haven't.`,
);
const failed = free.filter((f) => !run(f));
if (failed.length) {
  console.error(`\n\x1b[31m${failed.length}/${free.length} failed:\x1b[0m`);
  for (const f of failed) console.error(`  ${f}`);
  process.exit(1);
}
console.log(`\n\x1b[32mAll ${free.length} tests passed.\x1b[0m`);
