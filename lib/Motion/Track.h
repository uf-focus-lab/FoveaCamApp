// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include "Calibration.h"

namespace Motion {

// Constant-velocity target in the wide angular frame. Past `max_age_us` the
// prediction brakes to rest over `brake_us`, its velocity a blendStep of
// BRAKE_ORDER: smooth enough to invert the stiffest mirror model.
constexpr int BRAKE_ORDER = 8;

struct Track {
  uint32_t id = 0;
  Vec2 direction;    // rad at t_ref_us
  Vec2 velocity;     // rad/s
  double distance_mm = PARALLEL;
  uint64_t t_ref_us = 0;
  uint32_t max_age_us = 1'000'000;
  uint32_t brake_us = 20'000;

  Vec2 at(double t_us) const;
  bool stale(double t_us) const { return t_us - double(t_ref_us) > max_age_us; }
};

// A measurement arriving at `splice_us`. Outside an exposure it replaces the
// track. During one, only the velocity changes at the splice; the measured
// position and distance apply when the exposure closes.
struct TrackUpdate {
  Track now;
  bool deferred = false;
  Track later;
  uint64_t later_us = 0;
};

TrackUpdate update(const Track &current, const Track &measured,
                   uint64_t splice_us, const Window *exposure);

} // namespace Motion
