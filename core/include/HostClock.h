// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
#pragma once

#include <chrono>
#include <cstdint>

namespace Arv {

/** THE native host time authority: libc++ std::chrono::steady_clock, integer
 *  nanoseconds. All calibration offsets are expressed in THIS domain. */
inline int64_t steadyNowNs() {
  return std::chrono::duration_cast<std::chrono::nanoseconds>(
             std::chrono::steady_clock::now().time_since_epoch())
      .count();
}

inline int64_t steadyNowMs() { return steadyNowNs() / 1000000; }

} // namespace Arv
