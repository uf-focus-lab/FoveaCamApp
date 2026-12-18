// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <cstdint>

// At most one accepted action per interval.
class Throttle {
public:
  // True, and the interval restarts, when the previous action is at least
  // `interval_us` old.
  bool allow(uint64_t now, uint32_t interval_us) {
    if (used && now - last < interval_us) return false;
    mark(now);
    return true;
  }
  void mark(uint64_t now) {
    used = true;
    last = now;
  }

private:
  bool used = false;
  uint64_t last = 0;
};
