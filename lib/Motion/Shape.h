// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include "Types.h"
#include <vector>

namespace Motion {

// Ellipse R(axis) * (amp cos 2πφ, ratio * amp sin 2πφ).
struct Ring {
  uint32_t period_us;
  double amp_rad, ratio, axis_rad;
  bool invert;
};

// Rows sweep x from -amp_x to +amp_x (bidirectional rows alternate) at
// y stepping from -amp_y to +amp_y. A row without a following blank turns
// through a velocity ramp; a blank is a minimum-acceleration cubic transfer,
// braked to rest over `ramp_us` when it is long.
struct Raster {
  uint16_t rows;
  uint32_t row_us, blank_us, flyback_us;
  double amp_x_rad, amp_y_rad, axis_rad;
  bool bidirectional;
  uint32_t ramp_us = 3000;
};

// A periodic offset in the wide angular frame, before vergence and
// calibration.
struct Shape {
  enum class Kind : uint8_t { None, Ring, Raster };
  Kind kind = Kind::None;
  Motion::Ring ring{};
  Motion::Raster raster{};

  static Shape none() { return {}; }
  static Shape ellipse(const Motion::Ring &r);
  static Shape grid(const Motion::Raster &r);
  // Back-and-forth sweep of ±amp along `axis_rad`, turning in `turn_us`
  // (0 = velocity ramp).
  static Shape line(double amp_rad, uint32_t sweep_us, uint32_t turn_us,
                    double axis_rad);
  // Boustrophedon rows: Mirror Link's zigzag mode.
  static Shape snake(uint16_t rows, uint32_t row_us, uint32_t blank_us,
                     uint32_t flyback_us, double amp_x_rad, double amp_y_rad,
                     uint32_t ramp_us = 3000);
  // Unidirectional rows with a return in every blank.
  static Shape rasterScan(uint16_t rows, uint32_t row_us, uint32_t blank_us,
                          uint32_t flyback_us, double amp_x_rad,
                          double amp_y_rad, uint32_t ramp_us = 3000);

  uint32_t period() const;
  // `t` within one period.
  Vec2 offset(double t) const;
  bool blank(double t) const;
  // Times within (0, period) where the offset is only C1.
  std::vector<uint32_t> knots() const;
  // Null when the shape is drawable.
  const char *invalid() const;
};

} // namespace Motion
