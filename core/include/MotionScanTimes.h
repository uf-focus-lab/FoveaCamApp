// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <optional>

namespace Motion {

// The pair of times scans convert host times by, while any eye scans: an edit
// moves a scan's phase by what it says and by no drift of the clocks since.
// spec: docs/spec/orchestration/motion-stream.md#anchors
struct ScanTimes {
  int64_t hostNs = 0;
  double us = 0;

  double toController(int64_t ns) const { return us + double(ns - hostNs) / 1e3; }
  int64_t toHost(double at) const { return hostNs + std::llround((at - us) * 1e3); }

  // Where a scan anchored at `ns` starts its period, its command `leadUs` ahead.
  uint64_t anchorUs(int64_t ns, uint32_t leadUs) const {
    const auto at = uint64_t(std::max(0.0, toController(ns)));
    return at - std::min<uint64_t>(at, leadUs);
  }

  // The anchor from which a period of `toUs` goes on at `atUs` with the phase
  // that one of `fromUs` anchored at `anchorNs` has there.
  int64_t carried(int64_t anchorNs, double atUs, double fromUs, double toUs) const {
    const double since = atUs - toController(anchorNs);
    const double into = since - std::floor(since / fromUs) * fromUs;
    return toHost(atUs - into * toUs / fromUs);
  }
};

// The pair in force: the one the first scan took, until none flies.
inline const ScanTimes &keepTimes(std::optional<ScanTimes> &kept, bool scanning, const ScanTimes &fresh) {
  if (!kept || !scanning)
    kept = fresh;
  return *kept;
}

// The instant of the grid through `on`, `everyUs` apart, nearest to `openUs`.
inline uint64_t onGrid(double on, double openUs, uint32_t everyUs) {
  return uint64_t(std::max(0.0, on + std::round((openUs - on) / everyUs) * everyUs));
}

} // namespace Motion
