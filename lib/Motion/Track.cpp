// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include "Track.h"

#include "Profile.h"

#include <algorithm>

namespace Motion {

Vec2 Track::at(double t_us) const {
  const double age = t_us - double(t_ref_us);
  double moved = age;
  if (age > max_age_us) {
    const double tau = std::min(1.0, (age - max_age_us) / brake_us);
    moved = max_age_us + brake_us * (tau - blendIntegral(BRAKE_ORDER, tau));
  }
  return direction + velocity * (moved / 1e6);
}

} // namespace Motion
