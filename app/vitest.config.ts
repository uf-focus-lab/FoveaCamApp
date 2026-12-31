// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Session unit-test harness —
// plain-TS tests, no Electron: real `Channel`/`ServerSession`/`Hub`
// instances driven by a fake in-memory `Endpoint` pair (`test/
// fake-endpoint.ts`), session `build()` functions exercised against
// `vi.mock`ed registry/controller/store modules. Mirrors `vite.config.ts`'s
// path aliases so test files import the same way application code does.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { configDefaults, defineConfig } from "vitest/config";
import vue from "@vitejs/plugin-vue";

const PROJECT_ROOT = resolve(fileURLToPath(import.meta.url), "..");

/** The tests that the fast CI gate leaves to the full run: none unless CI_FAST=1. */
function ciSkips(): string[] {
  if (process.env.CI_FAST !== "1") return [];
  const { skip }: { skip: Record<string, string[]> } = JSON.parse(readFileSync(resolve(PROJECT_ROOT, "../scripts/ci-skip.json"), "utf8"));
  return Object.entries(skip).flatMap(([reason, files]) => files.filter((f) => f.startsWith("app/")).map((f) => {
    console.log(`- ${f} skipped (CI_FAST): ${reason}`);
    return f.slice("app/".length);
  }));
}

export default defineConfig({
  plugins: [vue()],
  resolve: {
    alias: {
      "@lib/agent/contracts": resolve(PROJECT_ROOT, "test/helpers/agent-contracts.ts"),
      "@": resolve(PROJECT_ROOT, "src"),
      "@lib": resolve(PROJECT_ROOT, "lib"),
      "@src": resolve(PROJECT_ROOT, "src"),
      "@modules": resolve(PROJECT_ROOT, "modules"),
      "@orchestrator": resolve(PROJECT_ROOT, "orchestrator"),
    },
  },
  test: {
    include: ["test/**/*.test.ts"],
    exclude: [...configDefaults.exclude, ...ciSkips()],
    environment: "node",
    // They end a test that hangs. No verdict is a matter of how fast the machine is.
    testTimeout: 60_000,
    hookTimeout: 60_000,
    setupFiles: ["test/helpers/patient.ts", "test/helpers/memory-graph.ts"],
    // Compiled for the window, not the server: these tests mount components and watch them re-render.
    testTransformMode: { web: ["camera-rows", "drag-rate", "ui-number-field", "claim-badge", "intrinsic-record-chip", "manage-cameras-config", "command-failure", "connector-dial-form", "range-select", "ui-dialog"].map(name => resolve(PROJECT_ROOT, `test/${name}.test.ts`)) },
  },
});
