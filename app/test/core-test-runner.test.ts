// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// The core test runner opens a real device only when it is told to. A copy of it runs
// here beside two harmless files, so a broken refusal opens nothing.

import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";

const CORE_TESTS = join(__dirname, "../../core/test");
let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "fovea-core-runner-"));
  copyFileSync(join(CORE_TESTS, "run.mjs"), join(dir, "run.mjs"));
  mkdirSync(join(dir, "support"));
  copyFileSync(join(CORE_TESTS, "support/rig.ts"), join(dir, "support/rig.ts"));
  writeFileSync(join(dir, "01-bench.ts"), '// rig: live camera\nimport "./support/rig.ts";\nconsole.log("DEVICE OPENED");\n');
  writeFileSync(join(dir, "01-plain.ts"), 'console.log("plain ran");\n');
  writeFileSync(join(dir, "02-other.ts"), 'console.log("other ran");\n');
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function runner(...args: string[]) {
  return node("run.mjs", ...args);
}
function node(file: string, ...args: string[]) {
  const { status, stdout, stderr } = spawnSync(process.execPath, [join(dir, file), ...args],
    { encoding: "utf8", env: { ...process.env, CI_FAST: "0" } });
  return { status, output: stdout + stderr };
}

it.each(["01-bench", "bench", "01"])("refuses %s, which names a rig test, and runs nothing", (name) => {
  const { status, output } = runner(name);
  expect(status).toBe(2);
  expect(output).toMatch(/01-bench\.ts opens real devices \(live camera\)[^]*--rig/);
  expect(output).not.toMatch(/DEVICE OPENED|plain ran/);
});

it.each([[], ["all"]])("sweeps past it (%s)", (...args) => {
  const { status, output } = runner(...args);
  expect(status).toBe(0);
  expect(output).toMatch(/plain ran/);
  expect(output).not.toMatch(/DEVICE OPENED/);
});

it.each([["--rig", "01-bench"], ["01-bench", "--rig"], ["--rig"]])("runs it with --rig (%s %s)", (...args) => {
  expect(runner(...args)).toMatchObject({ status: 0, output: expect.stringMatching(/DEVICE OPENED/) });
});

it("refuses one started without the runner, and starts it with --rig", () => {
  expect(node("01-bench.ts")).toMatchObject({ status: 2, output: expect.stringMatching(/01-bench\.ts opens real devices.*--rig/) });
  expect(node("01-bench.ts").output).not.toMatch(/DEVICE OPENED/);
  expect(node("01-bench.ts", "--rig")).toMatchObject({ status: 0, output: expect.stringMatching(/DEVICE OPENED/) });
});

it("every core test marked for the rig imports that refusal before anything else", () => {
  const marked = readdirSync(CORE_TESTS).filter((file) => /^\d.*\.ts$/.test(file) && /^\/\/ rig: /m.test(readFileSync(join(CORE_TESTS, file), "utf8")));
  expect(marked.length).toBeGreaterThan(0);
  for (const file of marked) expect(/^import .*$/m.exec(readFileSync(join(CORE_TESTS, file), "utf8"))![0], file).toBe('import "./support/rig.ts";');
});

it("runs every test it is given, and none when one of the names matches nothing", () => {
  expect(runner("01-plain", "02")).toMatchObject({ status: 0, output: expect.stringMatching(/plain ran[^]*other ran/) });
  const { status, output } = runner("02", "nowhere");
  expect(status).toBe(2);
  expect(output).toMatch(/No test matches "nowhere"/);
  expect(output).not.toMatch(/other ran/);
});
