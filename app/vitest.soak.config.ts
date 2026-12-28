// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Lab tools, in no tier of the gate; from app/:
//   ../node_modules/.bin/vitest run -c vitest.soak.config.ts [NAME]

import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const PROJECT_ROOT = resolve(fileURLToPath(import.meta.url), "..");

export default defineConfig({
  resolve: {
    alias: {
      "@": resolve(PROJECT_ROOT, "src"),
      "@lib": resolve(PROJECT_ROOT, "lib"),
      "@src": resolve(PROJECT_ROOT, "src"),
      "@modules": resolve(PROJECT_ROOT, "modules"),
      "@orchestrator": resolve(PROJECT_ROOT, "orchestrator"),
    },
  },
  test: {
    include: ["test/**/*-soak.ts", "test/every-app-opens.test.ts"],
    environment: "node",
    // One at a time, each in a process of its own.
    pool: "forks",
    maxWorkers: 1,
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
});
