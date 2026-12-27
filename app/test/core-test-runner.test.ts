// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// The core test runner opens a real device only when it is told to. A copy of it runs
// here beside two harmless files, so a broken refusal opens nothing.

import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "fovea-core-runner-"));
  copyFileSync(join(__dirname, "../../core/test/run.mjs"), join(dir, "run.mjs"));
  writeFileSync(join(dir, "01-bench.ts"), '// rig: live camera\nconsole.log("DEVICE OPENED");\n');
  writeFileSync(join(dir, "01-plain.ts"), 'console.log("plain ran");\n');
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function runner(...args: string[]) {
  const { status, stdout, stderr } = spawnSync(process.execPath, [join(dir, "run.mjs"), ...args],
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
