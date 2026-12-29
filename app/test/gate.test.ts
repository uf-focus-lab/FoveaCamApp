// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// scripts/gate.mjs never reads as green when it ran nothing. A copy of it runs in a small
// repository with locks of its own; its one real stage there is a stub.

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, normalize, resolve } from "node:path";
import { afterAll, beforeEach, expect, it } from "vitest";
import { NATIVE } from "../../scripts/gate-paths.mjs";

const ROOT = resolve(__dirname, "../.."), made: string[] = [];
let repo: string, locks: string;

const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: repo, stdio: "pipe" });
function write(path: string, text: string) {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), text);
}
function gate(...args: string[]) {
  const { CI: _, ...env } = process.env;
  const { status, stdout, stderr } = spawnSync(process.execPath, [join(repo, "scripts/gate.mjs"), ...args], { encoding: "utf8", env: { ...env, FOVEA_LOCK_DIR: locks } });
  return { status, output: stdout + stderr, last: stdout.trim().split("\n").at(-1)! };
}
const BOUNDARIES = ["commit", "--only", "boundaries"], NO_APPS = ["--skip", "every-app-opens"];

beforeEach(() => {
  made.push(repo = mkdtempSync(join(tmpdir(), "fovea-gate-")), locks = mkdtempSync(join(tmpdir(), "fovea-locks-")));
  mkdirSync(join(repo, "scripts"));
  for (const file of ["gate.mjs", "gate-paths.mjs"]) copyFileSync(join(ROOT, "scripts", file), join(repo, "scripts", file));
  write("scripts/check-boundaries.mjs", "");
  write("core/a.cpp", "1");
  write("app/a.ts", "1");
  git("init", "-q", "-b", "parent");
  git("add", ".");
  git("commit", "-q", "-m", "parent");
  git("checkout", "-q", "-b", "work");
});
afterAll(() => { for (const dir of made) rmSync(dir, { recursive: true, force: true }); });

it("passes on what ran, and its last line names every stage", () => {
  const { status, last } = gate(...BOUNDARIES);
  expect(status).toBe(0);
  expect(last).toMatch(/^passed\. Run: boundaries\. Skipped: .*unit.*\(--only\).*scripts.*\(nightly tier\)/);
  for (const stage of ["core-build", "simulator", "symbols", "types", "shaders", "host-tests", "core-tests"]) expect(last).toContain(stage);
  expect(readdirSync(locks)).toEqual([]);
});

it("fails with a stage that fails", () => {
  write("scripts/check-boundaries.mjs", "process.exit(1)");
  expect(gate(...BOUNDARIES)).toMatchObject({ status: 1, last: expect.stringMatching(/^FAILED: boundaries\. Run: boundaries/) });
});

it.each([
  [["commit", "--only", "host-tests"], /--only host-tests: a stage of the native tier, which was not asked for/],
  [["commit", "--only", "nowhere"], /No stage nowhere/],
  [["nightly", "--rounds", "0"], /--rounds 0/],
  [["nightly", "--rounds", "three"], /--rounds three/],
  [["nightly", "--rounds", "1.5"], /--rounds 1\.5/],
])("refuses %j", (args, why) => {
  const { status, output } = gate(...args);
  expect(status).toBe(1);
  expect(output).toMatch(why);
  expect(output).not.toMatch(/passed/);
});

it("says that nothing ran, with a code of its own, when the native code is the base's", () => {
  expect(gate("native", "--base", "work", ...NO_APPS)).toMatchObject({ status: 3, last: expect.stringMatching(/^NOTHING RUN.*core-build.*work already holds this commit: name the parent branch/) });
  write("app/a.ts", "2");
  git("commit", "-qam", "app only");
  const { status, output } = gate("native", "--base", "parent", ...NO_APPS);
  expect(status).toBe(3);
  expect(output).toMatch(/NOTHING RUN.*no native change since parent/);
  expect(output).not.toMatch(/passed/);
  expect(gate(...BOUNDARIES, "--skip", "boundaries").status).toBe(3);
});

it("opens every app though no native code changed", () => {
  mkdirSync(join(repo, "core/dist/.bin"), { recursive: true });
  write("acceptance/run.mjs", 'process.exit(process.argv[2] === "every-app-opens" && process.env.FOVEA_BACKGROUND === "1" ? 0 : 1)');
  expect(gate("native", "--base", "work")).toMatchObject({ status: 0, last: expect.stringMatching(/^passed\. Run: every-app-opens\. Skipped: .*core-build/) });
});

it("sees a native change, committed or not, and tells a commit gate of it", () => {
  for (const change of [() => write("core/new.cpp", "2"), () => { git("add", "."); git("commit", "-qm", "native"); }]) {
    change();
    expect(gate(...BOUNDARIES, "--base", "parent").last).toMatch(/native tier, not asked for though its code changed/);
  }
});

it("flies every scenario of motion-virtual when the motion code changed, and says why not otherwise", () => {
  const NATIVE_STAGES = ["core-build", "simulator", "host-build", "firmware-build", "symbols", "host-tests", "core-tests", "every-app-opens"];
  const native = () => gate("native", "--base", "parent", "--skip", NATIVE_STAGES.join());
  write("test/build/motion-virtual", '#!/bin/sh\n[ "$*" = --once ]');
  chmodSync(join(repo, "test/build/motion-virtual"), 0o755);
  write("core/src/Camera.cpp", "2");
  expect(native()).toMatchObject({ status: 3, last: expect.stringMatching(/motion-virtual \(no motion change since parent\)/) });
  for (const path of ["lib/Motion/Lane.cpp", "core/src/MotionPlanner.cpp", "core/include/MotionStream.h", "lib/Protocol/Packet.h", "firmware/src/main.cpp"]) {
    write(path, "2");
    expect(native()).toMatchObject({ status: 0, last: expect.stringMatching(/^passed\. Run: motion-virtual\./) });
    rmSync(join(repo, path));
  }
});

it("does not start beside a running holder, and takes over loudly from a dead gate only", async () => {
  const lock = join(locks, "fovea-quiet.lock"), hold = (token: string) => { rmSync(lock, { recursive: true, force: true }); mkdirSync(lock); writeFileSync(join(lock, token), ""); };
  const dead = spawn(process.execPath, ["-e", ""]);
  await new Promise((done) => dead.on("exit", done));

  hold(`gate-${process.pid}`);
  expect(gate(...BOUNDARIES)).toMatchObject({ status: 2, output: expect.stringMatching(/is held by gate-\d+, which is running/) });
  hold(`another-worker-${dead.pid}`);
  expect(gate(...BOUNDARIES)).toMatchObject({ status: 2, output: expect.stringMatching(/is held by another-worker/) });
  expect(existsSync(join(lock, `another-worker-${dead.pid}`))).toBe(true);
  hold(`gate-${dead.pid}`);
  expect(gate(...BOUNDARIES)).toMatchObject({ status: 0, output: expect.stringMatching(/!!!.*gate-\d+ has ended.*Taken over/) });
  expect(existsSync(lock)).toBe(false);
});

it("the native tier depends on every file outside its folders that its code names", () => {
  const sources = execFileSync("git", ["ls-files", "core", "lib", "firmware", "test"], { cwd: ROOT, encoding: "utf8" }).split("\n")
    .filter((file) => /(\.(ts|mjs|cjs|js|py|txt|cpp|h|cmake|ini)|Makefile)$/.test(file));
  const named = new Set(sources.flatMap((file) =>
    [...readFileSync(join(ROOT, file), "utf8").matchAll(/(?:\.\.\/)+[\w./-]+\.\w+/g)].map(([path]) => normalize(join(dirname(file), path))))
    .filter((path) => existsSync(join(ROOT, path)) && !/^(node_modules|\.\.)\//.test(path)));
  expect(named.size).toBeGreaterThan(0);
  expect([...named].filter((path) => !NATIVE.some((held) => path === held || path.startsWith(`${held}/`)))).toEqual([]);
});
