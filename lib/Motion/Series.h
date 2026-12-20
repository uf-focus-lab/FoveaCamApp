// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

// Truncated Taylor series in time about one instant: c[k] = f^(k)(t) / k!,
// time in microseconds. Exact derivatives of the intended path for the
// kinematics stage.

#include "Types.h"

namespace Motion {

struct Series {
  static constexpr int N = 12;
  double c[N] = {};

  static Series constant(double v) {
    Series s;
    s.c[0] = v;
    return s;
  }
  // v + rate * (time - now)
  static Series line(double v, double rate) {
    Series s;
    s.c[0] = v;
    s.c[1] = rate;
    return s;
  }
  double value() const { return c[0]; }
  // k-th time derivative.
  double derivative(int k) const {
    double f = 1;
    for (int i = 2; i <= k; i++)
      f *= i;
    return c[k] * f;
  }
  // Series of the derivative; the last coefficient is lost.
  Series differentiated() const {
    Series d;
    for (int k = 0; k + 1 < N; k++)
      d.c[k] = (k + 1) * c[k + 1];
    return d;
  }
};

inline Series operator+(Series a, const Series &b) {
  for (int k = 0; k < Series::N; k++)
    a.c[k] += b.c[k];
  return a;
}
inline Series operator-(Series a, const Series &b) {
  for (int k = 0; k < Series::N; k++)
    a.c[k] -= b.c[k];
  return a;
}
inline Series operator*(Series a, double v) {
  for (double &x : a.c)
    x *= v;
  return a;
}
inline Series operator*(double v, Series a) { return a * v; }
inline Series operator+(Series a, double v) {
  a.c[0] += v;
  return a;
}
inline Series operator-(Series a, double v) {
  a.c[0] -= v;
  return a;
}
inline Series operator*(const Series &a, const Series &b) {
  Series r;
  for (int k = 0; k < Series::N; k++)
    for (int i = 0; i <= k; i++)
      r.c[k] += a.c[i] * b.c[k - i];
  return r;
}
inline Series operator/(const Series &a, const Series &b) {
  Series q;
  for (int k = 0; k < Series::N; k++) {
    double v = a.c[k];
    for (int i = 1; i <= k; i++)
      v -= b.c[i] * q.c[k - i];
    q.c[k] = v / b.c[0];
  }
  return q;
}

inline void sincos(const Series &u, Series &s, Series &c) {
  s = c = Series{};
  s.c[0] = std::sin(u.c[0]);
  c.c[0] = std::cos(u.c[0]);
  for (int k = 1; k < Series::N; k++) {
    double ds = 0, dc = 0;
    for (int j = 1; j <= k; j++) {
      ds += j * u.c[j] * c.c[k - j];
      dc -= j * u.c[j] * s.c[k - j];
    }
    s.c[k] = ds / k;
    c.c[k] = dc / k;
  }
}

inline Series tan(const Series &u) {
  Series s, c;
  sincos(u, s, c);
  return s / c;
}

inline Series atan2(const Series &y, const Series &x) {
  const Series rate = (x * y.differentiated() - y * x.differentiated()) / (x * x + y * y);
  Series z;
  z.c[0] = std::atan2(y.c[0], x.c[0]);
  for (int k = 1; k < Series::N; k++)
    z.c[k] = rate.c[k - 1] / k;
  return z;
}

struct Series2 {
  Series x, y;

  static Series2 constant(Vec2 v) { return {Series::constant(v.x), Series::constant(v.y)}; }
  static Series2 line(Vec2 v, Vec2 rate) {
    return {Series::line(v.x, rate.x), Series::line(v.y, rate.y)};
  }
  Vec2 value() const { return {x.c[0], y.c[0]}; }
  Vec2 derivative(int k) const { return {x.derivative(k), y.derivative(k)}; }
};

inline Series2 operator+(const Series2 &a, const Series2 &b) { return {a.x + b.x, a.y + b.y}; }
inline Series2 operator-(const Series2 &a, const Series2 &b) { return {a.x - b.x, a.y - b.y}; }
inline Series2 operator*(const Series2 &a, double v) { return {a.x * v, a.y * v}; }
inline Series2 operator*(const Series2 &a, const Series &s) { return {a.x * s, a.y * s}; }
inline Series2 operator+(const Series2 &a, Vec2 v) { return {a.x + v.x, a.y + v.y}; }
inline Series2 operator-(const Series2 &a, Vec2 v) { return {a.x - v.x, a.y - v.y}; }

inline Series2 rotate(const Series2 &p, double rad) {
  // Shapes rotate by their own fixed axis, call after call.
  thread_local double last = 0, c = 1, s = 0;
  if (rad != last) {
    c = std::cos(rad);
    s = std::sin(rad);
    last = rad;
  }
  return {p.x * c - p.y * s, p.x * s + p.y * c};
}

} // namespace Motion
