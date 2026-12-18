// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include "Types.h"
#include <limits>

namespace Motion {

// d is half the differential DAC code: Vdiff * 65535 / 400.
constexpr double D_PER_VOLT = 65535.0 / 400.0;

inline double voltsToD(double volts) { return volts * D_PER_VOLT; }
inline double dToVolts(double d) { return d / D_PER_VOLT; }
inline Vec2 voltsToD(Vec2 v) { return v * D_PER_VOLT; }
inline Vec2 dToVolts(Vec2 d) { return d / D_PER_VOLT; }

// Largest |d| that keeps both electrodes on the rails and the differential
// drive within `limit_volts`.
int16_t rangeD(double bias_volts, double limit_volts);

// Full cubic in two variables, terms x³ x²y xy² y³ x² xy y² x y 1 (the
// Regression expansion of ply [3, 2, 1, 0]).
template <class T> double cubic(const T (&c)[10], Vec2 p) {
  const double x = p.x, y = p.y;
  const double terms[10] = {x * x * x, x * x * y, x * y * y, y * y * y, x * x,
                            x * y,     y * y,     x,         y,         1};
  double sum = 0;
  for (int i = 0; i < 10; i++)
    sum += double(c[i]) * terms[i];
  return sum;
}

struct Cubic2 {
  float x[10] = {}, y[10] = {};

  Vec2 operator()(Vec2 p) const;
};

// Angle (rad) to differential volts for one eye. A raw model treats angles
// as volts.
struct EyeModel {
  bool raw = true;
  Cubic2 a2v, v2a;
  Vec2 drift;

  Vec2 volts(Vec2 angle) const;
  // Exact inverse of `volts` near the fitted map, seeded by v2a.
  Vec2 angle(Vec2 volts) const;
};

constexpr double PARALLEL = std::numeric_limits<double>::infinity();

// Symmetric fixation of a wide-frame gaze ray at `distance_mm`.
struct Geometry {
  double baseline_mm = 0;
  double shift_rad = 0;

  Vec2 eye(Vec2 direction, double distance_mm, Eye eye) const;
};

} // namespace Motion
