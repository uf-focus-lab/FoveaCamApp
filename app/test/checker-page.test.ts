// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// Both eyes of a checker at the rig's geometry, 50 a second each, on a real page.
// spec: docs/spec/application/mirror-link.md#checker-delivery
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

/** Of the page's main thread, for each displayed result. It takes about 3 ms. */
const BUDGET_MS = 16;

it("a page shows checker results without falling behind them", { timeout: 180_000 }, () => {
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./checker-page.mjs", import.meta.url))], { encoding: "utf8" });
  const line = run.stdout.split("\n").find(text => text.startsWith("RESULT "));
  expect(line, run.stderr).toBeDefined();
  const page = JSON.parse(line!.slice(7));
  expect(page.cells).toBeGreaterThan(1500);
  expect(page.results).toBeGreaterThan(0);
  expect(page.mostPerFrame).toBe(1);
  expect(page.framesToClear).toBeLessThanOrEqual(3);
  expect(page.elements).toBeLessThan(50);
  expect(page.mainThreadMs).toBeLessThan(BUDGET_MS);
  // The exposed share goes on changing meanwhile, ten times a second for six seconds.
  expect(page.shares).toBeGreaterThan(30);
  expect(page.shareLateMs).toBeLessThan(500);
});
