// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

// How often a consumer wants frames, and the one rule producers shed by.
// spec: docs/spec/orchestration/core-streams.md#demand

#include <cmath>
#include <cstdint>
#include <limits>

namespace Demand {

constexpr double EVERY_FRAME = std::numeric_limits<double>::infinity();

/** Keeps the first frame of each 1/hz slot of the frames' own clock, so two
 *  eyes exposed together are kept or shed together and a second shed at the
 *  same rate removes nothing. A source near or under `hz` loses no frame. */
class Shed {
public:
  bool keep(uint64_t stampNs, double hz) {
    const auto interval = static_cast<double>(
        static_cast<int64_t>(stampNs) - static_cast<int64_t>(last_));
    last_ = stampNs;
    if (hz == EVERY_FRAME)
      return true;
    if (!(hz > 0))
      return false;
    const double period = 1e9 / hz;
    const auto slot = static_cast<int64_t>(static_cast<double>(stampNs) / period);
    if (interval > 0 && interval < NEAR * period && slot == slot_)
      return false;
    slot_ = slot;
    return true;
  }

private:
  static constexpr double NEAR = 0.9;
  uint64_t last_ = 0;
  int64_t slot_ = -1;
};

} // namespace Demand
