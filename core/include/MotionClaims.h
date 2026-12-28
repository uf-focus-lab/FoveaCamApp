// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <algorithm>
#include <array>
#include <cstdint>

namespace Motion {

// Per eye, how many claims had been made when a request was.
using ClaimCounts = std::array<uint64_t, 2>;

// The newest claim on an eye has it.
class Claims {
public:
  ClaimCounts claim(uint8_t eyes) {
    for (int e = 0; e < 2; e++)
      if (eyes & (1 << e))
        made_[e]++;
    return made_;
  }
  const ClaimCounts &made() const { return made_; }
  // Those of `eyes` that nothing has claimed since `of`.
  uint8_t newest(uint8_t eyes, const ClaimCounts &of) const {
    uint8_t left = 0;
    for (int e = 0; e < 2; e++)
      if ((eyes & (1 << e)) && made_[e] == of[e])
        left |= uint8_t(1 << e);
    return left;
  }

private:
  ClaimCounts made_ = {0, 0};
};

// A halted eye moves only on a request claimed after the halt.
class Halts {
public:
  void halt(uint8_t eyes, const ClaimCounts &of) {
    for (int e = 0; e < 2; e++)
      if (eyes & (1 << e))
        at_[e] = std::max(at_[e], of[e]);
  }
  // Those of `eyes` that a request which made the claims `of` may move.
  uint8_t movable(uint8_t eyes, const ClaimCounts &of) const {
    uint8_t out = 0;
    for (int e = 0; e < 2; e++)
      if ((eyes & (1 << e)) && of[e] >= at_[e])
        out |= uint8_t(1 << e);
    return out;
  }

private:
  ClaimCounts at_ = {0, 0};
};

} // namespace Motion
