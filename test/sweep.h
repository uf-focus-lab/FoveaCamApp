// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <cstdlib>
#include <cstring>

// FULL_SWEEP=1 runs a planner sweep's whole grid, by hand; no test tier does.
// Where a grid is cut without it, the cut says what it leaves out.
inline bool fullSweep() {
  const char *full = std::getenv("FULL_SWEEP");
  return full && std::strcmp(full, "0");
}
