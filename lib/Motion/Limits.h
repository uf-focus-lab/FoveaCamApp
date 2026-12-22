// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <Protocol/Limits.h>
#include <cstdint>

namespace Motion {

// Electrical envelope of one lane in d units (see Protocol/Limits.h).
// Integer rates keep the arrival checks exact.
struct Limits {
  int16_t range_d;
  uint32_t slew_d_per_ms;
  uint32_t accel_d_per_ms2;
  uint32_t join_d_per_ms;
  uint16_t min_duration_us;
  uint16_t max_duration_us;
  // How far a transient command may pass range_d: start, end and rest
  // values keep to range_d, the command between them to peak_d().
  int16_t headroom_d = 0;

  int32_t peak_d() const { return int32_t(range_d) + headroom_d; }

  double slew() const { return slew_d_per_ms / 1e3; }     // d/us
  double accel() const { return accel_d_per_ms2 / 1e6; }  // d/us²
  double join() const { return join_d_per_ms / 1e3; }     // d/us
};

inline constexpr Limits baselineLimits() {
  namespace L = Protocol::Limits;
  return {L::D_MAX, L::SLEW_D_PER_MS, L::ACCELERATION_D_PER_MS2,
          L::JOIN_STEP_D_PER_MS, 1, UINT16_MAX};
}

inline constexpr Limits liftedLimits() {
  Limits l = baselineLimits();
  namespace L = Protocol::Limits;
  l.slew_d_per_ms = L::LIFTED_SLEW_D_PER_MS;
  l.accel_d_per_ms2 = L::LIFTED_ACCELERATION_D_PER_MS2;
  l.join_d_per_ms = L::LIFTED_JOIN_STEP_D_PER_MS;
  return l;
}

} // namespace Motion
