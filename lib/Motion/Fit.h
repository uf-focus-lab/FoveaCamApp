// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include "Check.h"
#include <algorithm>
#include <vector>

namespace Motion {

enum class Fault : uint8_t {
  None,
  Duration,
  Range,
  Slew,
  Accel,
  Join,
  Accuracy,
  Late,
  Shape,
};

inline Fault fault(Verdict v) {
  switch (v) {
  case Verdict::Ok:
    return Fault::None;
  case Verdict::Duration:
    return Fault::Duration;
  case Verdict::Range:
    return Fault::Range;
  case Verdict::Slew:
    return Fault::Slew;
  case Verdict::Accel:
    return Fault::Accel;
  default:
    return Fault::Join;
  }
}

// End of the emitted path.
struct Tail {
  Point16 p;
  Join join;
  uint64_t t_us = 0;
  uint32_t next_seq = 0;

  Vec2 velocity() const {
    return Vec2{double(join.dx), double(join.dy)} * (3.0 / join.duration_us);
  }
};

struct FitOptions {
  uint16_t min_us = 250;
  uint16_t max_us = 4000;
  // Inner controls from least squares against the path rather than along
  // its tangents, for segments of at least `min_us`.
  bool precise = false;
};

namespace detail {

inline int16_t quantize(double v) {
  const double r = std::round(v);
  return int16_t(r > 32767 ? 32767 : r < -32768 ? -32768 : r);
}

// Second-order one-sided derivative; `h` < 0 looks backwards.
template <class Path> Vec2 rate(const Path &path, double t, double h) {
  const Vec2 a = path.at(t), b = path.at(t + h), c = path.at(t + 2 * h);
  return (b * 4.0 - a * 3.0 - c) / (2 * h);
}

inline double bezier(double a, double b, double c, double d, double u) {
  const double v = 1 - u;
  return v * v * v * a + 3 * u * v * v * b + 3 * u * u * v * c + u * u * u * d;
}

// Round the inner controls of one axis, floor or ceiling each, to keep the
// endpoint accelerations and the join step closest to the exact cubic.
inline void roundInner(double p0, double a, double b, double p3, double lead,
                       double T, double Tp, double back, int16_t &p1,
                       int16_t &p2) {
  double best = 1e300;
  for (int i = 0; i < 2; i++)
    for (int j = 0; j < 2; j++) {
      const double c1 = i ? std::ceil(a) : std::floor(a);
      const double c2 = j ? std::ceil(b) : std::floor(b);
      const double start = std::fabs(p0 - 2 * c1 + c2);
      const double end = std::fabs(c1 - 2 * c2 + p3);
      const double step = std::fabs((c1 - p0) / T - back / Tp) * T;
      const double cost = std::max(std::max(start, end), step) +
                          1e-3 * std::fabs(c1 - p0 - lead);
      if (cost < best) {
        best = cost;
        p1 = quantize(c1);
        p2 = quantize(c2);
      }
    }
}

// Floor or ceiling of the inner controls `a`, `b`, whichever lies closest
// to `truth`, the path at u = k / 16.
inline double roundClosest(double p0, double a, double b, double p3, const double (&truth)[16],
                           int16_t &p1, int16_t &p2) {
  double best = 1e300;
  for (int i = 0; i < 2; i++)
    for (int j = 0; j < 2; j++) {
      const double c1 = i ? std::ceil(a) : std::floor(a);
      const double c2 = j ? std::ceil(b) : std::floor(b);
      double worst = 0;
      for (int k = 1; k < 16; k++)
        worst = std::max(worst, std::fabs(bezier(p0, c1, c2, p3, k / 16.0) - truth[k]));
      if (worst < best) {
        best = worst;
        p1 = quantize(c1);
        p2 = quantize(c2);
      }
    }
  return best;
}

// Inner controls closest to `truth` in least squares over the quantised
// ends, rounded as above.
inline double fitInner(double p0, double p3, const double (&truth)[16], int16_t &p1,
                       int16_t &p2) {
  double s11 = 0, s12 = 0, s22 = 0, r1 = 0, r2 = 0;
  for (int k = 1; k < 16; k++) {
    const double u = k / 16.0, v = 1 - u;
    const double b1 = 3 * u * v * v, b2 = 3 * u * u * v;
    const double r = truth[k] - v * v * v * p0 - u * u * u * p3;
    s11 += b1 * b1;
    s12 += b1 * b2;
    s22 += b2 * b2;
    r1 += b1 * r;
    r2 += b2 * r;
  }
  const double det = s11 * s22 - s12 * s12;
  return roundClosest(p0, (r1 * s22 - r2 * s12) / det, (r2 * s11 - r1 * s12) / det, p3, truth,
                      p1, p2);
}

// Hermite cubic from the tail state to the path at tail + T, quantised.
template <class Path>
Fault hermite(const Path &path, const Tail &tail, uint16_t T, const Limits &l,
              Segment &s, bool precise = false) {
  const double t0 = double(tail.t_us), t1 = t0 + T, third = T / 3.0;
  const double h = std::min(1.0, T / 4.0);
  const Vec2 chained = tail.velocity(), start = rate(path, t0, h);
  const Vec2 lead = peak(chained - start) * third <= 0.5 ? chained : start;
  const Vec2 end = path.at(t1), arrive = rate(path, t1, -h);
  const double Tp = tail.join.duration_us;
  s.duration_us = T;
  s.p3x = quantize(end.x);
  s.p3y = quantize(end.y);
  roundInner(tail.p.x, tail.p.x + lead.x * third, s.p3x - arrive.x * third,
             s.p3x, lead.x * third, T, Tp, tail.join.dx, s.p1x, s.p2x);
  roundInner(tail.p.y, tail.p.y + lead.y * third, s.p3y - arrive.y * third,
             s.p3y, lead.y * third, T, Tp, tail.join.dy, s.p1y, s.p2y);
  if (precise) {
    double tx[16], ty[16];
    for (int k = 1; k < 16; k++) {
      const Vec2 p = path.at(t0 + k / 16.0 * T);
      tx[k] = p.x;
      ty[k] = p.y;
    }
    fitInner(tail.p.x, s.p3x, tx, s.p1x, s.p2x);
    fitInner(tail.p.y, s.p3y, ty, s.p1y, s.p2y);
  }
  for (int k = 1; k < 16; k++) {
    const double u = k / 16.0, t = t0 + u * T;
    const Vec2 truth = path.at(t);
    const Vec2 fitted{bezier(tail.p.x, s.p1x, s.p2x, s.p3x, u),
                      bezier(tail.p.y, s.p1y, s.p2y, s.p3y, u)};
    if (peak(fitted - truth) > 0.9 * path.tolerance(t))
      return Fault::Accuracy;
  }
  return fault(check(l, tail.p, tail.join, s));
}

} // namespace detail

// Emit segments from `tail` to `end_us`. Path provides `Vec2 at(double)` in
// d and `double tolerance(double)`. `hint` carries the last good duration.
template <class Path>
Fault fit(const Path &path, Tail &tail, uint64_t end_us, const Limits &l,
          const FitOptions &o, std::vector<Segment> &out, uint16_t &hint) {
  const uint16_t longest = std::min(o.max_us, l.max_duration_us);
  while (tail.t_us < end_us) {
    const uint64_t remaining = end_us - tail.t_us;
    const uint16_t floor = uint16_t(std::min<uint64_t>(o.min_us, remaining));
    uint64_t T = remaining <= longest
                     ? remaining
                     : std::min<uint64_t>(longest, std::max<uint64_t>(2u * hint, floor));
    if (T < remaining && remaining - T < o.min_us)
      T = remaining <= longest ? remaining : remaining / 2;
    Segment s{};
    for (;;) {
      const Fault f = detail::hermite(path, tail, uint16_t(T), l, s, o.precise && T >= o.min_us);
      if (f == Fault::None)
        break;
      if (T <= floor)
        return f;
      T = std::max<uint64_t>(T / 2, floor);
    }
    out.push_back(s);
    hint = uint16_t(T);
    tail.join = Join::after(s);
    tail.p = s.p3();
    tail.t_us += T;
    tail.next_seq++;
  }
  return Fault::None;
}

} // namespace Motion
