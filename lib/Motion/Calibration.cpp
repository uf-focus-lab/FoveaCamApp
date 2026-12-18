// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include "Calibration.h"

namespace Motion {

int16_t rangeD(double bias_volts, double limit_volts) {
  double rail = limit_volts / 2;
  if (bias_volts < rail)
    rail = bias_volts;
  if (200 - bias_volts < rail)
    rail = 200 - bias_volts;
  if (!(rail > 0))
    return 0;
  const double d = std::floor(rail * 65535.0 / 200.0);
  return d > 32767 ? 32767 : int16_t(d);
}

Vec2 Cubic2::operator()(Vec2 p) const { return {cubic(x, p), cubic(y, p)}; }

Vec2 EyeModel::volts(Vec2 angle) const {
  return raw ? angle : a2v(angle - drift);
}

Vec2 EyeModel::angle(Vec2 v) const {
  if (raw)
    return v;
  Vec2 a = v2a(v) + drift;
  constexpr double h = 1e-6;
  for (int i = 0; i < 12; i++) {
    const Vec2 p = volts(a), e = v - p;
    if (peak(e) < 1e-8)
      break;
    const Vec2 u = volts({a.x + h, a.y}), w = volts({a.x, a.y + h});
    const double j00 = u.x - p.x, j01 = w.x - p.x, j10 = u.y - p.y,
                 j11 = w.y - p.y;
    const double det = j00 * j11 - j01 * j10;
    if (det == 0)
      break;
    a.x += h * (j11 * e.x - j01 * e.y) / det;
    a.y += h * (j00 * e.y - j10 * e.x) / det;
  }
  return a;
}

Vec2 Geometry::eye(Vec2 direction, double distance_mm, Eye which) const {
  const double sign = which == Eye::L ? 1 : -1;
  Vec2 out = direction;
  if (distance_mm > 0 && distance_mm < PARALLEL) {
    const double x = distance_mm * std::tan(direction.x);
    out.x = std::atan2(x + sign * baseline_mm / 2, distance_mm);
  }
  out.y += sign * shift_rad;
  return out;
}

} // namespace Motion
