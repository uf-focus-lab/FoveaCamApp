// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include "Series.h"
#include "Swing.h"
#include "Types.h"
#include <algorithm>
#include <vector>

namespace Motion {

// R(axis) * (amp cos 2π·cycles_x·φ, ratio * amp sin(2π·cycles_y·φ + phase)):
// an ellipse at one cycle per axis, a Lissajous figure otherwise (1:2 is a
// figure eight).
struct Ring {
  uint32_t period_us;
  double amp_rad, ratio, axis_rad;
  bool invert;
  uint8_t cycles_x = 1, cycles_y = 1;
  double phase_rad = 0;
  static constexpr uint8_t MAX_CYCLES = 16;
};

// A gap between rows as constant acceleration for `ramp_us`, a coast and
// constant acceleration for `ramp_us`, with the phases shared by both axes.
struct Turn {
  uint32_t ramp_us = 0, coast_us = 0;
  // Both ramps share one acceleration on every axis: a single segment.
  bool parabola = false;
  // Nonzero: the velocity ramps are blendStep(smooth - 1) instead, so the
  // turn joins the rows with `smooth` continuous derivatives.
  uint8_t smooth = 0;
  // The ramps and coast are the command's own on a modelled lane: a
  // parabolic bang-bang convolved with `shaper`, the mirror reaching the
  // next row `settle_us` after the bang-bang ends. The lane plans its path.
  bool commanded = false;
  Shaper shaper;
  uint32_t settle_us = 0;
  static Turn smoothed(uint32_t ramp_us, uint32_t coast_us, uint8_t order) {
    Turn t{ramp_us, coast_us};
    t.smooth = order;
    return t;
  }
  static Turn swung(uint32_t ramp_us, uint32_t coast_us, const Shaper &shaper, uint32_t settle_us) {
    Turn t{ramp_us, coast_us};
    t.commanded = true;
    t.shaper = shaper;
    t.settle_us = settle_us;
    return t;
  }
  uint32_t duration() const { return 2 * ramp_us + coast_us + settle_us; }
  bool active() const { return ramp_us > 0; }
  // The shortest segment the turn is fitted with.
  uint32_t shortest() const {
    return parabola ? 2 * ramp_us : coast_us ? std::min(ramp_us, coast_us) : ramp_us;
  }
};

// Rows sweep x from -amp_x to +amp_x (bidirectional rows alternate) at
// y stepping from -amp_y to +amp_y. A row without a following blank turns
// through a velocity ramp. A blank follows `turn` (`back` after the last
// row) when active, otherwise a minimum-acceleration cubic transfer, braked
// to rest over `ramp_us` when it is long.
struct Raster {
  uint16_t rows;
  uint32_t row_us, blank_us, flyback_us;
  double amp_x_rad, amp_y_rad, axis_rad;
  bool bidirectional;
  uint32_t ramp_us = 3000;
  Turn turn, back;
  // Nonzero: minimum-time turns start every row but the first this long after
  // the one before, a row and its blank together.
  uint32_t pitch_us = 0;

  uint32_t stride() const { return row_us + blank_us; }
  // The gap after `row`: its blank, and the flyback after the last row.
  uint32_t gap(unsigned row) const { return blank_us + (row + 1u == rows ? flyback_us : 0); }
  // Where the gap after `row` starts, from the period start.
  double gapStart(unsigned row) const { return double(row) * stride() + row_us; }
  const Turn &turnAfter(unsigned row) const { return row + 1u == rows ? back : turn; }
};

// Bounds for minimum-time turns. `gain[i][j]` bounds |∂d_i/∂u_j| over the
// pattern, u being the unrotated pattern axes. A phase of length T keeps
// the rounding of one quantised segment of that length inside the caps.
struct TurnLimits {
  double gain[2][2];
  double slew_d_per_us, accel_d_per_us2;
  uint32_t min_phase_us;
  double slew_rounding_d = 3, accel_rounding_d = 9;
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

  // Resizes the shape about its centre.
  void scale(double part) {
    ring.amp_rad *= part;
    raster.amp_x_rad *= part;
    raster.amp_y_rad *= part;
  }
  double size() const {
    return kind == Kind::Ring ? ring.amp_rad : std::hypot(raster.amp_x_rad, raster.amp_y_rad);
  }

  uint32_t period() const;
  // `t` within one period.
  Vec2 offset(double t) const;
  // Exact Taylor series of the offset about `t`, within one period.
  Series2 series(double t) const;
  // `t`, or the start of the next row when `t` is in a blank or within
  // `room_us` of its row's end.
  double rowStart(double t, double room_us = 0) const;
  bool blank(double t) const;
  // Times within (0, period) where the offset is only C1.
  std::vector<uint32_t> knots() const;
  // The constant-speed part of each row, from the period start; empty for
  // a ring.
  struct Sweep {
    int32_t start_us;
    uint32_t length_us;
  };
  std::vector<Sweep> sweeps() const;
  // Null when the shape is drawable.
  const char *invalid() const;
  // Appends what tells this shape from any other to a memo key.
  void appendKey(std::vector<double> &key) const;
};

// `r` with every blank at its minimum duration under `l`. A nonzero
// `period_us` keeps that period and lengthens the rows instead, within its
// pitch where it has one. False when the rows alone exceed `l`.
bool fastestTurns(Raster &r, const TurnLimits &l, uint32_t period_us = 0);

} // namespace Motion
