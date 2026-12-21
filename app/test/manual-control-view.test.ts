// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Manual-control center-view coercion (app/modules/manual-control/contract.ts).
// `coerceView` maps any untyped value onto the current union. Behavior spec:
// docs/spec/application/manual-control.md §views.

import { describe, expect, it } from "vitest";
import { coerceView } from "@modules/manual-control/contract";

describe("manual-control coerceView", () => {
  it("passes the current union values through unchanged", () => {
    for (const v of ["sliced", "disparity", "anaglyph", "sgbm"] as const)
      expect(coerceView(v)).toBe(v);
  });

  it("falls back to sliced for anything unrecognized", () => {
    for (const v of ["", "bogus", undefined, null, 3, {}])
      expect(coerceView(v)).toBe("sliced");
  });
});
