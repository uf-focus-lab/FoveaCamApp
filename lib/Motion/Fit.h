// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include "Check.h"
#include <algorithm>
#include <complex>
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
  // Per axis, the lightly damped mode the command error so far drives:
  // ∫ e(τ) exp(pole (t − τ)) dτ, d·µs.
  std::complex<double> ring[2] = {};
  // How far the segments of the last fit() leave a path the caps cannot
  // follow (FitOptions::nearest), d.
  double off_d = 0;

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
  // Where no segment follows the path within the tolerance and the caps, fly
  // the one within the caps that returns to it soonest.
  bool nearest = false;
};

namespace detail {

// How many units past the rounding of its least-squares controls a segment
// looks for controls within the tolerance and the caps.
constexpr int NEAREST_REACH = 8;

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

// Join cost of inner controls `c1`, `c2` of one axis: the endpoint
// acceleration steps and the join step against the previous segment.
inline double joinCost(double p0, double c1, double c2, double p3, double lead, double T,
                       double Tp, double back) {
  const double start = std::fabs(p0 - 2 * c1 + c2);
  const double end = std::fabs(c1 - 2 * c2 + p3);
  const double step = std::fabs((c1 - p0) / T - back / Tp) * T;
  return std::max(std::max(start, end), step) + 1e-3 * std::fabs(c1 - p0 - lead);
}

// One axis of a segment against the path samples `truth` at u = k / 16 and
// the caps.
struct Axis {
  double p0, p3, lead, T, Tp, back;
  int32_t previous;
  const double (&truth)[16];
  const double (&room)[16];
  const Limits &l;

  // Worst error over the samples; above 1 when outside the tolerance.
  double error(double c1, double c2) const {
    double worst = 0;
    for (int k = 1; k < 16; k++)
      worst = std::max(worst, std::fabs(bezier(p0, c1, c2, p3, k / 16.0) - truth[k]) / room[k]);
    return worst;
  }
  bool within(int32_t c1, int32_t c2) const {
    const int32_t x[4] = {int32_t(p0), c1, c2, int32_t(p3)};
    const int64_t t = int64_t(T), tp = int64_t(Tp);
    // A segment starting outside the range may return from there.
    const int32_t bound = std::max<int32_t>(l.peak_d(), std::abs(x[0]));
    for (int i = 1; i < 4; i++)
      if (outside(x[i], int16_t(std::min<int32_t>(bound, INT16_MAX))) || slews(x[i - 1], x[i], t, l.slew_d_per_ms))
        return false;
    for (int i = 2; i < 4; i++)
      if (accelerates(x[i - 2], x[i - 1], x[i], t, l.accel_d_per_ms2))
        return false;
    return !steps(x[1] - x[0], previous, t, tp, l.join_d_per_ms);
  }
  // Floor or ceiling of `a`, `b` within the tolerance and the caps: the
  // lowest join cost, or with `closest` the lowest error; false when none
  // is.
  bool round(double a, double b, bool closest, int16_t &p1, int16_t &p2) const {
    return nearest(a, b, 0, closest, p1, p2);
  }
  // As round(), from the integer controls up to `reach` farther out, ring by
  // ring until a ring holds none within the tolerance.
  bool nearest(double a, double b, int reach, bool closest, int16_t &p1, int16_t &p2) const {
    double best = 1e300;
    const double lo[2] = {std::floor(a), std::floor(b)}, hi[2] = {std::ceil(a), std::ceil(b)};
    for (int r = 0; r <= reach; r++) {
      bool tolerated = false;
      for (double c1 = lo[0] - r; c1 <= hi[0] + r; c1++)
        for (double c2 = lo[1] - r; c2 <= hi[1] + r; c2++) {
          if (r && c1 > lo[0] - r && c1 < hi[0] + r && c2 > lo[1] - r && c2 < hi[1] + r)
            continue;
          const double e = error(c1, c2);
          tolerated = tolerated || e <= 1;
          const double cost = closest ? e : joinCost(p0, c1, c2, p3, lead, T, Tp, back);
          if (cost < best && e <= 1 && within(quantize(c1), quantize(c2))) {
            best = cost;
            p1 = quantize(c1);
            p2 = quantize(c2);
          }
        }
      if (r && !tolerated)
        break;
    }
    return best < 1e300;
  }
  // Inner controls closest to `truth` in least squares over the quantised
  // ends.
  void leastSquares(double &a, double &b) const {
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
    a = (r1 * s22 - r2 * s12) / det;
    b = (r2 * s11 - r1 * s12) / det;
  }
};

// How a mode of pole `pole` (rad/µs) decays from u = k / 16 of a segment
// of `T` to its end.
struct Decays {
  std::complex<double> to_end[17];
  Decays(double T, std::complex<double> pole) {
    for (int k = 0; k <= 16; k++)
      to_end[k] = std::exp(pole * (T * (1 - k / 16.0)));
  }
};

// How much a segment's error drives a mode by its end, from the error at
// u = k / 16 (Simpson's rule).
inline std::complex<double> drive(const double (&error)[17], double T, const Decays &decays) {
  std::complex<double> sum = 0;
  for (int k = 0; k <= 16; k++) {
    const double w = k == 0 || k == 16 ? 1 : k % 2 ? 4 : 2;
    sum += w * error[k] * decays.to_end[k];
  }
  return sum * (T / 48.0);
}

// Floor or ceiling of every control of an axis that keeps the mode `pole`
// stillest, within the tolerance and the caps: the rounding error of one
// segment cancels the last's instead of ringing the mirror. False when no
// rounding fits.
inline bool steer(const Axis &x, const double (&candidates)[2][2], double end, double t0path,
                  std::complex<double> pole, std::complex<double> &ring, int16_t &p1,
                  int16_t &p2, int16_t &p3) {
  const std::complex<double> carried = ring * std::exp(pole * x.T);
  const Decays decays(x.T, pole);
  double best = 1e300;
  std::complex<double> kept = ring;
  for (double c3 : {std::floor(end), std::ceil(end)}) {
    const Axis y{x.p0, c3, x.lead, x.T, x.Tp, x.back, x.previous, x.truth, x.room, x.l};
    for (const auto &c : candidates)
      for (int i = 0; i < 4; i++) {
        const double c1 = i & 1 ? std::ceil(c[0]) : std::floor(c[0]);
        const double c2 = i & 2 ? std::ceil(c[1]) : std::floor(c[1]);
        if (y.error(c1, c2) > 1 || !y.within(quantize(c1), quantize(c2)))
          continue;
        double e[17];
        e[0] = x.p0 - t0path;
        for (int k = 1; k < 16; k++)
          e[k] = bezier(x.p0, c1, c2, c3, k / 16.0) - x.truth[k];
        e[16] = c3 - end;
        const std::complex<double> z = carried + drive(e, x.T, decays);
        if (std::abs(z) < best) {
          best = std::abs(z);
          kept = z;
          p1 = quantize(c1);
          p2 = quantize(c2);
          p3 = quantize(c3);
        }
      }
  }
  ring = kept;
  return best < 1e300;
}

// `l` for a segment from `p`: one starting outside the range may return from
// there.
inline Limits widened(Limits l, Point16 p) {
  const int32_t from = std::max(std::abs(int32_t(p.x)), std::abs(int32_t(p.y)));
  if (from > l.peak_d())
    l.range_d = int16_t(std::min<int32_t>(INT16_MAX, from - l.headroom_d));
  return l;
}

// Hermite cubic from the tail state to the path at tail + T, quantised. The
// inner controls round to the smoothest join that keeps the segment within
// the tolerance and the caps, falling back to the least-squares controls
// when no rounding along the tangents does; `precise` tries those first and
// rounds to the closest. On an axis whose path names a lightly damped mode
// every control rounds instead to keep that mode still (`steer`), carried
// across segments in `ring`.
template <class Path>
Fault hermite(const Path &path, const Tail &tail, uint16_t T, const Limits &l,
              Segment &s, bool precise = false, std::complex<double> (*ring)[2] = nullptr) {
  const double t0 = double(tail.t_us), t1 = t0 + T, third = T / 3.0;
  const double h = std::min(1.0, T / 4.0);
  const Vec2 chained = tail.velocity(), start = rate(path, t0, h);
  const Vec2 lead = peak(chained - start) * third <= 0.5 ? chained : start;
  const Vec2 end = path.at(t1), arrive = rate(path, t1, -h);
  const double Tp = tail.join.duration_us ? tail.join.duration_us : 1;
  s.duration_us = T;
  s.p3x = quantize(end.x);
  s.p3y = quantize(end.y);
  double tx[16] = {}, ty[16] = {}, room[16] = {};
  for (int k = 1; k < 16; k++) {
    const double t = t0 + k / 16.0 * T;
    const Vec2 p = path.at(t);
    tx[k] = p.x;
    ty[k] = p.y;
    room[k] = 0.9 * path.tolerance(t);
  }
  const Axis axes[2] = {
      {double(tail.p.x), double(s.p3x), lead.x * third, double(T), Tp, double(tail.join.dx),
       tail.join.dx, tx, room, l},
      {double(tail.p.y), double(s.p3y), lead.y * third, double(T), Tp, double(tail.join.dy),
       tail.join.dy, ty, room, l}};
  const double tangent[2][2] = {{tail.p.x + lead.x * third, s.p3x - arrive.x * third},
                                {tail.p.y + lead.y * third, s.p3y - arrive.y * third}};
  int16_t *inner[2][2] = {{&s.p1x, &s.p2x}, {&s.p1y, &s.p2y}};
  bool fits = true;
  const Vec2 begin = path.at(t0);
  int16_t *outer[2] = {&s.p3x, &s.p3y};
  for (int a = 0; a < 2; a++) {
    const Axis &x = axes[a];
    double la, lb;
    x.leastSquares(la, lb);
    if (const std::complex<double> pole = path.pole(a); ring && pole != 0.0) {
      const double candidates[2][2] = {{tangent[a][0], tangent[a][1]}, {la, lb}};
      if (steer(x, candidates, a ? end.y : end.x, a ? begin.y : begin.x, pole, (*ring)[a],
                *inner[a][0], *inner[a][1], *outer[a]))
        continue;
    }
    const double first[2] = {precise ? la : tangent[a][0], precise ? lb : tangent[a][1]};
    const double second[2] = {precise ? tangent[a][0] : la, precise ? tangent[a][1] : lb};
    // The roundings of the preferred controls, of the others, then of the
    // least-squares controls farther out.
    if (x.round(first[0], first[1], precise, *inner[a][0], *inner[a][1]) ||
        x.round(second[0], second[1], precise, *inner[a][0], *inner[a][1]) ||
        x.nearest(la, lb, NEAREST_REACH, precise, *inner[a][0], *inner[a][1]))
      continue;
    fits = false;
    *inner[a][0] = quantize(first[0]);
    *inner[a][1] = quantize(first[1]);
  }
  if (!fits) {
    for (int k = 1; k < 16; k++) {
      const double u = k / 16.0;
      const Vec2 fitted{bezier(tail.p.x, s.p1x, s.p2x, s.p3x, u),
                        bezier(tail.p.y, s.p1y, s.p2y, s.p3y, u)};
      if (peak(fitted - Vec2{tx[k], ty[k]}) > room[k])
        return Fault::Accuracy;
    }
  }
  return fault(check(widened(l, tail.p), tail.p, tail.join, s));
}

// The shortest time in which a mass accelerating at most at `accel` comes to
// rest at 0 from `x` moving at `v`.
inline double returning(double x, double v, double accel) {
  const double s = x + v * std::fabs(v) / (2 * accel), side = s < 0 ? -1 : 1;
  return side * v / accel + 2 * std::sqrt(std::max(0.0, (v * v / 2 + side * accel * x) / accel / accel));
}

// The segment of `T` within the caps from the tail that returns to the path
// soonest. The control polygon's legs step by at most the acceleration cap:
// every such polygon is tried. Fault::Range when all leave the range.
template <class Path>
Fault nearest(const Path &path, const Tail &tail, uint16_t T, const Limits &l, Segment &s,
              std::complex<double> (&ring)[2], double &off) {
  const double t0 = double(tail.t_us), t1 = t0 + T, h = std::min(1.0, T / 4.0);
  const Vec2 end = path.at(t1), arrive = rate(path, t1, h);
  const Vec2 bend = (arrive - rate(path, t0, h)) / double(T);
  const double leg = std::floor(l.slew() * T / 3), Tp = std::max<double>(tail.join.duration_us, 1);
  const int turn = int(l.accel() * T * T / 6);
  Vec2 truth[17];
  for (int k = 0; k <= 16; k++)
    truth[k] = path.at(t0 + k / 16.0 * T);
  s.duration_us = T;
  for (int a = 0; a < 2; a++) {
    const int32_t from = a ? tail.p.y : tail.p.x, back = a ? tail.join.dy : tail.join.dx;
    const double to = a ? end.y : end.x, speed = a ? arrive.y : arrive.x;
    // What the path itself turns with is not left to return with.
    const double spare = std::max(l.accel() - std::fabs(a ? bend.y : bend.x), l.accel() / 10);
    const int32_t bound = std::max<int32_t>(l.peak_d(), std::abs(from));
    const double carried = back * T / Tp;
    double best = 1e300;
    int32_t c1 = 0, c2 = 0, c3 = 0;
    for (const double first : {std::floor(carried), std::ceil(carried)}) {
      const int32_t leg1 = int32_t(std::clamp(first, -leg, leg));
      if (steps(leg1, back, T, int64_t(Tp), l.join_d_per_ms))
        continue;
      for (int32_t leg2 = leg1 - turn; leg2 <= leg1 + turn; leg2++)
        for (int32_t leg3 = leg2 - turn; leg3 <= leg2 + turn; leg3++) {
          const int32_t p1 = from + leg1, p2 = p1 + leg2, p3 = p2 + leg3;
          if (std::abs(leg2) > leg || std::abs(leg3) > leg || std::abs(p1) > bound ||
              std::abs(p2) > bound || std::abs(p3) > bound)
            continue;
          if (const double t = returning(p3 - to, 3.0 * leg3 / T - speed, spare); t < best)
            best = t, c1 = p1, c2 = p2, c3 = p3;
        }
    }
    if (best == 1e300)
      return Fault::Range;
    (a ? s.p1y : s.p1x) = int16_t(c1);
    (a ? s.p2y : s.p2x) = int16_t(c2);
    (a ? s.p3y : s.p3x) = int16_t(c3);
    double error[17];
    for (int k = 0; k <= 16; k++) {
      error[k] = bezier(from, c1, c2, c3, k / 16.0) - (a ? truth[k].y : truth[k].x);
      off = std::max(off, std::fabs(error[k]));
    }
    if (const std::complex<double> pole = path.pole(a); pole != 0.0)
      ring[a] = ring[a] * std::exp(pole * double(T)) + drive(error, T, Decays(T, pole));
  }
  return fault(check(widened(l, tail.p), tail.p, tail.join, s));
}

} // namespace detail

// Emit segments from `tail` to `end_us`. Path provides `Vec2 at(double)` in
// d and `double tolerance(double)`. `hint` carries the last good duration.
template <class Path>
Fault fit(const Path &path, Tail &tail, uint64_t end_us, const Limits &l,
          const FitOptions &o, std::vector<Segment> &out, uint16_t &hint) {
  const uint16_t longest = std::min(o.max_us, l.max_duration_us);
  tail.off_d = 0;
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
      std::complex<double> ring[2] = {tail.ring[0], tail.ring[1]};
      const Fault f =
          detail::hermite(path, tail, uint16_t(T), l, s, o.precise && T >= o.min_us, &ring);
      if (f == Fault::None) {
        tail.ring[0] = ring[0];
        tail.ring[1] = ring[1];
      }
      if (f == Fault::None)
        break;
      if (T <= floor) {
        if (!o.nearest)
          return f;
        // Rounding leaves a shorter segment no room to return: it may run on
        // past `end_us`.
        T = std::max<uint64_t>(T, o.min_us);
        if (const Fault g = detail::nearest(path, tail, uint16_t(T), l, s, tail.ring, tail.off_d);
            g != Fault::None)
          return g;
        break;
      }
      // Shorter, leaving no remainder shorter than the shortest segment
      // where the span allows: quantisation dominates such a segment.
      uint64_t next = std::max<uint64_t>(T / 2, floor);
      if (next < remaining && remaining - next < o.min_us && remaining >= 2u * o.min_us &&
          remaining - o.min_us < T)
        next = remaining - o.min_us;
      T = next;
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
