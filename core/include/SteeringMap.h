// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <array>
#include <cstddef>

#include <Motion/Calibration.h>

namespace Motion {

// 3x3, row-major.
using Homography = std::array<double, 9>;

// One eye's steering chain, mirror volts to the fovea-to-wide homography:
// the volts-to-angle cubic plus drift, then the angle-to-homography quadratic
// per element (terms x² xy y² x y 1). Double coefficients, evaluated term by
// term in the host's order, so it matches the host's conversions to double
// rounding.
// spec: docs/spec/orchestration/pipes.md#pose-link
struct SteeringMap {
  static constexpr size_t TERMS = 6;
  double v2a[2][10] = {};
  Vec2 drift;
  double a2h[9][TERMS] = {};

  Vec2 angle(Vec2 volts) const { return Vec2{cubic(v2a[0], volts), cubic(v2a[1], volts)} + drift; }

  Homography homography(Vec2 volts) const { return homographyAt(angle(volts)); }
  Homography homographyAt(Vec2 a) const {
    const double terms[TERMS] = {a.x * a.x, a.x * a.y, a.y * a.y, a.x, a.y, 1};
    Homography h;
    for (size_t e = 0; e < h.size(); e++) {
      double sum = 0;
      for (size_t k = 0; k < TERMS; k++)
        sum += a2h[e][k] * terms[k];
      h[e] = sum;
    }
    return h;
  }
};

} // namespace Motion
