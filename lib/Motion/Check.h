// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

// Arrival checks of a SEGMENTS item in exact integer arithmetic. The
// firmware and the host planner run this same code. Every bound is per axis.

#include "Limits.h"
#include "Segment.h"

namespace Motion {

enum class Verdict : uint8_t { Ok, Duration, Range, Slew, Accel, Join };

// The last control-polygon leg (P3 - P2) of the segment before a join and its
// duration. A held pose joins with zero velocity.
struct Join {
  int32_t dx = 0, dy = 0;
  uint16_t duration_us = 1;

  static Join rest() { return {}; }
  static Join after(const Segment &s) {
    return {int32_t(s.p3x) - s.p2x, int32_t(s.p3y) - s.p2y, s.duration_us};
  }
  bool moving() const { return dx != 0 || dy != 0; }
};

namespace detail {
inline int64_t magnitude(int64_t v) { return v < 0 ? -v : v; }

inline bool outside(int32_t v, int16_t range) { return magnitude(v) > range; }

// 3 |b - a| / T > slew
inline bool slews(int32_t a, int32_t b, int64_t T, uint32_t per_ms) {
  return 3 * magnitude(int64_t(b) - a) * 1000 > int64_t(per_ms) * T;
}

// 6 |a - 2b + c| / T² > acceleration
inline bool accelerates(int32_t a, int32_t b, int32_t c, int64_t T,
                        uint32_t per_ms2) {
  return 6 * magnitude(int64_t(a) - 2 * int64_t(b) + c) * 1'000'000 >
         int64_t(per_ms2) * T * T;
}

// |3 a / T - 3 b / Tp| > join step
inline bool steps(int32_t a, int32_t b, int64_t T, int64_t Tp,
                  uint32_t per_ms) {
  return 3 * magnitude(int64_t(a) * Tp - int64_t(b) * T) * 1000 >
         int64_t(per_ms) * T * Tp;
}
} // namespace detail

inline Verdict check(const Limits &l, Point16 p0, Join previous,
                     const Segment &s) {
  using namespace detail;
  const int64_t T = s.duration_us;
  if (T == 0 || T < l.min_duration_us || T > l.max_duration_us)
    return Verdict::Duration;
  const int32_t x[4] = {p0.x, s.p1x, s.p2x, s.p3x};
  const int32_t y[4] = {p0.y, s.p1y, s.p2y, s.p3y};
  for (int i = 1; i < 4; i++)
    if (magnitude(x[i]) > l.peak_d() || magnitude(y[i]) > l.peak_d())
      return Verdict::Range;
  for (int i = 1; i < 4; i++)
    if (slews(x[i - 1], x[i], T, l.slew_d_per_ms) ||
        slews(y[i - 1], y[i], T, l.slew_d_per_ms))
      return Verdict::Slew;
  for (int i = 2; i < 4; i++)
    if (accelerates(x[i - 2], x[i - 1], x[i], T, l.accel_d_per_ms2) ||
        accelerates(y[i - 2], y[i - 1], y[i], T, l.accel_d_per_ms2))
      return Verdict::Accel;
  const int64_t Tp = previous.duration_us ? previous.duration_us : 1;
  if (steps(x[1] - x[0], previous.dx, T, Tp, l.join_d_per_ms) ||
      steps(y[1] - y[0], previous.dy, T, Tp, l.join_d_per_ms))
    return Verdict::Join;
  return Verdict::Ok;
}

// Check a run of segments in order; `bad` receives the first refused index.
inline Verdict checkAll(const Limits &l, Point16 p0, Join previous,
                        const Segment *s, unsigned count, unsigned *bad) {
  for (unsigned i = 0; i < count; i++) {
    const Verdict v = check(l, p0, previous, s[i]);
    if (v != Verdict::Ok) {
      if (bad)
        *bad = i;
      return v;
    }
    p0 = s[i].p3();
    previous = Join::after(s[i]);
  }
  return Verdict::Ok;
}

} // namespace Motion
