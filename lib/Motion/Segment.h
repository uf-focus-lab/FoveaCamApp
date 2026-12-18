// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include "Types.h"

namespace Motion {

// Cubic Bézier in d units, wire layout of the SEGMENTS item. P0 is the
// previous segment's P3.
struct Segment {
  uint16_t duration_us;
  int16_t p1x, p1y, p2x, p2y, p3x, p3y;

  Point16 p1() const { return {p1x, p1y}; }
  Point16 p2() const { return {p2x, p2y}; }
  Point16 p3() const { return {p3x, p3y}; }
};
static_assert(sizeof(Segment) == 14, "Segment must match the wire item");

// Position in d and velocity in d/us.
struct Sample {
  float x, y, vx, vy;
};

inline float bezier(float a, float b, float c, float d, float u) {
  const float v = 1.0f - u;
  return v * v * v * a + 3.0f * u * v * v * b + 3.0f * u * u * v * c +
         u * u * u * d;
}

inline float bezierRate(float a, float b, float c, float d, float u) {
  const float v = 1.0f - u;
  return 3.0f * (v * v * (b - a) + 2.0f * u * v * (c - b) + u * u * (d - c));
}

// Evaluate at `t_us` from the segment start, clamped to the segment.
inline Sample evaluate(Point16 p0, const Segment &s, float t_us) {
  const float T = s.duration_us;
  float u = t_us / T;
  u = u < 0.0f ? 0.0f : u > 1.0f ? 1.0f : u;
  return {bezier(p0.x, s.p1x, s.p2x, s.p3x, u),
          bezier(p0.y, s.p1y, s.p2y, s.p3y, u),
          bezierRate(p0.x, s.p1x, s.p2x, s.p3x, u) / T,
          bezierRate(p0.y, s.p1y, s.p2y, s.p3y, u) / T};
}

} // namespace Motion
