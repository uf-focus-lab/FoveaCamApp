// The shader on this machine's GPU, in a hidden Electron page. spec: docs/spec/orchestration/frame-surface.md#stages
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("draws every stage as its reference does", { timeout: 60_000 }, () => {
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./surface-gl.mjs", import.meta.url))], { encoding: "utf8" });
  expect((run.stdout + run.stderr).split("\n").filter((line) => line.startsWith("FAIL"))).toEqual([]);
  expect(run.status).toBe(0);
});
