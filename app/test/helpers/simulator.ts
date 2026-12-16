// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// MIT license.
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** The firmware simulator binary. A missing binary fails the soak instead of
 *  skipping it: build it with `cmake -S test -B test/build && cmake --build test/build`. */
export function firmwareSimulator(): string {
  const path = process.env.FOVEA_VISIT_SIM
    ?? fileURLToPath(new URL("../../../test/build/fovea-fw-sim", import.meta.url));
  if (!existsSync(path)) throw new Error(`firmware simulator not built at ${path}`);
  return path;
}
