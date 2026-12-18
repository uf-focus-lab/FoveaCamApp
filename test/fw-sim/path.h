// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Reference paths for the firmware tests: smooth functions of time cut into
// Hermite cubics, and an independent double-precision evaluator of a queued
// segment list.

#pragma once

#include <cmath>
#include <cstdint>
#include <functional>
#include <vector>

#include <Protocol/Packet.h>

namespace Path {

struct Point {
  double x = 0, y = 0;
};

// Position and velocity (d, d/µs) at `t` µs.
using Function = std::function<void(double t, Point &p, Point &v)>;

inline int16_t round16(double v) { return int16_t(std::lround(v)); }

// Segments of duration T covering [t0, t0 + n T) of f, each a Hermite cubic.
inline std::vector<Packet::Segment> cut(const Function &f, double t0,
                                        unsigned n, uint16_t T) {
  std::vector<Packet::Segment> out;
  for (unsigned k = 0; k < n; k++) {
    Point p0, v0, p1, v1;
    f(t0 + k * double(T), p0, v0);
    f(t0 + (k + 1) * double(T), p1, v1);
    const double h = T / 3.0;
    out.push_back({T, round16(p0.x + v0.x * h), round16(p0.y + v0.y * h),
                   round16(p1.x - v1.x * h), round16(p1.y - v1.y * h),
                   round16(p1.x), round16(p1.y)});
  }
  return out;
}

// x = A (1 - cos(w t)), y = -A/2 (1 - cos(w t)): starts and ends each period
// at rest on (0, 0).
inline Function swing(double A, double periodUs) {
  const double w = 2 * M_PI / periodUs;
  return [=](double t, Point &p, Point &v) {
    p = {A * (1 - std::cos(w * t)), -A / 2 * (1 - std::cos(w * t))};
    v = {A * w * std::sin(w * t), -A / 2 * w * std::sin(w * t)};
  };
}

// A queued lane: segments from a start time and P0.
struct Queue {
  uint64_t start = 0;
  Point p0;
  std::vector<Packet::Segment> segments;

  // Position at `t`; before the start or after the end the endpoints hold.
  Point at(uint64_t t) const {
    Point p = p0;
    uint64_t s = start;
    for (const auto &seg : segments) {
      const uint64_t e = s + seg.duration_us;
      if (t < s) return p;
      if (t < e) {
        const double u = double(t - s) / seg.duration_us, w = 1 - u;
        auto b = [&](double a, double b1, double c, double d) {
          return w * w * w * a + 3 * u * w * w * b1 + 3 * u * u * w * c +
                 u * u * u * d;
        };
        return {b(p.x, seg.p1x, seg.p2x, seg.p3x),
                b(p.y, seg.p1y, seg.p2y, seg.p3y)};
      }
      p = {double(seg.p3x), double(seg.p3y)};
      s = e;
    }
    return p;
  }
  uint64_t end() const {
    uint64_t e = start;
    for (const auto &seg : segments) e += seg.duration_us;
    return e;
  }
  // Keeps segments [0, n) and appends `more`.
  void replace(size_t n, const std::vector<Packet::Segment> &more) {
    segments.resize(n);
    segments.insert(segments.end(), more.begin(), more.end());
  }
};

} // namespace Path
