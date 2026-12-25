// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Trigger-sync MATCH-JOIN-coupled PURE decisions (spec disparity-scope
// §trigger-sync): the budget-derived pair window and the engaged-only gating —
// free-run (disengaged) behavior must be untouched by construction. The
// generic core (preconditions, rate window, failure line, op chain) is shared
// with manual-control and exercised in trigger-sync-core.test.ts.

import { describe, expect, it } from "vitest";
import {
  MATCH_STALE_MS,
  matchStaleMsFor,
  pairWindowNs,
} from "@modules/disparity-scope/trigger-sync";

describe("pairWindowNs", () => {
  it("is half the trigger interval, in ns", () => {
    expect(pairWindowNs(20)).toBe(10e6);
    expect(pairWindowNs(2.5)).toBe(1.25e6);
  });
});

describe("matchStaleMsFor", () => {
  it("free-run keeps the default horizon exactly", () => {
    expect(matchStaleMsFor(false, 500)).toBe(MATCH_STALE_MS);
    expect(matchStaleMsFor(false, null)).toBe(MATCH_STALE_MS);
    expect(matchStaleMsFor(true, null)).toBe(MATCH_STALE_MS);
  });

  it("engaged: 4× the trigger interval, floored at the default", () => {
    expect(matchStaleMsFor(true, 500)).toBe(2000);
    expect(matchStaleMsFor(true, 10)).toBe(MATCH_STALE_MS); // 40 < 300 — floor
  });
});
