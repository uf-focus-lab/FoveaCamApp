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

TrackUpdate update(const Track &current, const Track &measured,
                   uint64_t splice_us, const Window *exposure) {
  if (!exposure || !exposure->contains(splice_us))
    return {measured};
  Track now = current;
  now.direction = current.at(double(splice_us));
  now.velocity = measured.velocity;
  now.t_ref_us = splice_us;
  const uint64_t expiry = measured.t_ref_us + measured.max_age_us;
  now.max_age_us = expiry > splice_us ? uint32_t(expiry - splice_us) : 0;
  now.brake_us = measured.brake_us;
  return {now, true, measured, exposure->close_us};
}

} // namespace Motion
