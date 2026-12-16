// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Center-view scan overlay helpers (spec docs/spec/application/mirror-link.md §views): the
// path polyline (closed on request — the session publishes `scan_path_closed`
// with the path).

import { describe, expect, it } from "vitest";
import {
  polylinePath,
} from "@modules/mirror-link/overlay";

describe("polylinePath", () => {
  const pts = [
    { x: 0, y: 0 },
    { x: 10, y: 0 },
    { x: 10, y: 5 },
  ];
  it("draws an open path", () => {
    expect(polylinePath(pts, false)).toBe("M 0 0 L 10 0 L 10 5");
  });
  it("closes on request", () => {
    expect(polylinePath(pts, true)).toBe("M 0 0 L 10 0 L 10 5 Z");
  });
  it("draws nothing below two points", () => {
    expect(polylinePath([], true)).toBe("");
    expect(polylinePath([{ x: 1, y: 1 }], false)).toBe("");
  });
});
