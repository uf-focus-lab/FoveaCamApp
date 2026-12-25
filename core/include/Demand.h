// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

// How often a consumer wants frames, and the one rule producers shed by.
// spec: docs/spec/orchestration/core-streams.md#demand

#include <algorithm>
#include <cstdint>
#include <limits>
#include <utility>

namespace Demand {

constexpr double EVERY_FRAME = std::numeric_limits<double>::infinity();

/** Keeps one frame per 1/hz slot of the frames' own clock, and lends one slot
 *  either way, so an irregular source loses nothing while it is no faster than
 *  `hz`. A faster one has no slot to lend: it keeps the first frame of each
 *  slot, so two eyes exposed together are kept or shed together and a second
 *  shed at the same rate removes nothing. */
class Shed {
public:
  bool keep(uint64_t stampNs, double hz) {
    const bool advanced = stampNs > std::exchange(last_, stampNs);
    if (hz == EVERY_FRAME)
      return true;
    if (!(hz > 0))
      return false;
    if (!advanced)
      return true;
    const auto slot = static_cast<int64_t>(static_cast<double>(stampNs) * hz / 1e9);
    if (std::exchange(hz_, hz) != hz || next_ > slot + LENT + 1)
      next_ = slot - LENT;
    next_ = std::max(next_, slot - LENT);
    if (next_ > slot + LENT)
      return false;
    ++next_;
    return true;
  }

private:
  static constexpr int64_t LENT = 1;
  uint64_t last_ = 0;
  double hz_ = 0;
  int64_t next_ = 0; // the next slot nothing was kept for
};

} // namespace Demand
