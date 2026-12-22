// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

// A turn planned on the command: a parabolic bang-bang from one command line
// to another, convolved with an input shaper so the mirror's resonance is
// left still across a band of resonances, and the mirror path it makes
// through a plant.

#include "Mirror.h"
#include "Series.h"
#include <array>
#include <complex>
#include <functional>
#include <vector>

namespace Motion {

// Impulses summing to one. Convolved with a command,
// the shaper of order n (ZV convolved n times) leaves a lightly damped mode
// still with n vanishing derivatives of its residual about the design
// resonance.
struct Shaper {
  static constexpr int MOST = 4;
  uint8_t taps = 1;
  double at_us[MOST] = {0};
  double weight[MOST] = {1};

  // A nonzero `insensitivity` leaves that residual at the design resonance
  // of a second-order shaper (extra-insensitive) to widen the band it
  // keeps still.
  static Shaper of(int order, double hz, double q, double insensitivity = 0);
  int order() const { return taps - 1; }
  double length() const { return at_us[taps - 1]; }
  double centroid() const;
  // The ringing it leaves of a mode at `hz`, `q`, as a fraction of the
  // unshaped command's.
  double residual(double hz, double q) const;
};

class Swing {
public:
  // A command line of one axis: value at local time `at_s` and rate.
  struct Line {
    double value = 0, rate = 0, at_s = 0;
    double operator()(double s) const { return value + rate * (s - at_s); }
  };
  // One axis of the base turn: two ramps of `ramp_us` around a coast of
  // `coast_us` at `coast`, from `from` (followed until 0) to `to` (from
  // 2 ramps + coast), both shifted ahead by the shaper's centroid.
  struct Arc {
    double x0, v0, coast, x1, v1;
    double ramp, length;
    // The base command and its first two derivatives at local time `u`.
    void at(double u, double (&out)[3]) const;
  };

  // The base arc onto `to` in `ramp_us` + `coast_us` + `ramp_us`, shaped by
  // `shaper`, the command leaving `from` at local time 0.
  static Arc arc(const Line &from, const Line &to, uint32_t ramp_us, uint32_t coast_us,
                 const Shaper &shaper);
  // Caps on the shaped command of every axis and the shortest stretch
  // between its knots.
  struct Limits {
    double slew_d_per_us, accel_d_per_us2, range_d;
    double min_phase_us;
    // The acceleration cap holds for the shaped command rather than the
    // base arc: its taps spread a steeper ramp.
    bool shaped_accel = false;
    // How far the turn may pass range_d between its lines.
    double headroom_d = 0;
  };
  // A pair of lines one axis turns between; `to` is placed from the turn's
  // end, `after_us` past the base arc and the shaper.
  struct Ends {
    Line from, to;
  };
  // Whether ramps of `ramp_us` around a coast make every axis of `ends`
  // fit `l`, the turn lasting `length_us` before the shaper and `after_us`.
  static bool fits(const std::vector<Ends> &ends, const Shaper &shaper, const Limits &l,
                   uint32_t length_us, uint32_t ramp_us, double after_us);
  // The ringing a base arc of `length_us` with ramps of `ramp_us` leaves, d.
  using Ringing = std::function<double(uint32_t length_us, uint32_t ramp_us)>;
  // The shortest base arc for `ends`, at least `least_us` long, its ramp:
  // of those that fit, the one that rings least, or the longest without
  // `ringing`. False when none fits.
  static bool fastest(const std::vector<Ends> &ends, const Shaper &shaper, const Limits &l,
                      double after_us, uint32_t &length_us, uint32_t &ramp_us,
                      uint32_t least_us = 0, const Ringing &ringing = {});
  // The shortest base arc for `ends`, at least `least_us` long, whose turn
  // with the coast after it lasts `gap_us`; false when none fits.
  static bool within(const std::vector<Ends> &ends, const Shaper &shaper, const Limits &l,
                     double gap_us, uint32_t least_us, uint32_t &length_us, uint32_t &ramp_us,
                     const Ringing &ringing = {});

  // Mode ringing the base arc leaves through a plant whose resonance is
  // `hz`, `q`, before shaping, d.
  static double ringing(const Arc &a, const Mirror::Plant &plant);

  // What a time `t_us` leaves of the mode of `plant`: its decay and phase.
  static std::complex<double> decay(const Mirror::Plant &plant, double t_us);

  // The shaped turn of both axes and the response of `plant` (its delay
  // ignored) to the command's departure from `from`, through `until_s`.
  void build(const Arc (&axes)[2], const Shaper &shaper, const Mirror::Plant (&plant)[2],
             double until_s);
  // Departure of the command from the `from` line, at local time `s`.
  Series command(int axis, double s) const;
  // Departure of the plant's output from the `from` line's.
  Series mirror(int axis, double s) const;
  // Builds the response through `until_s`, where mirror() reads it cheaply.
  void reach(double until_s);
  // When the command reaches the `to` line.
  double end() const { return end_; }
  // Local time from which the plant's output stays within `eps` of the `to`
  // line's response on both axes.
  double settled(double eps);

private:
  static constexpr int MOST = Mirror::MAX_ORDER + 3;
  struct Axis {
    Arc arc;
    int n = 0, out = 0;
    double M[MOST][MOST] = {};
    // exp(M · STEP_US): the state over one whole step.
    double step[MOST][MOST] = {};
    double slowest = 0, lag = 0;
    std::vector<double> s;
    std::vector<std::array<double, MOST>> z;
  };
  void input(const Axis &a, double s, double (&e)[3]) const;
  void grow(Axis &a, double until);
  void state(const Axis &a, double s, double (&z)[MOST]) const;

  Shaper shaper_;
  std::vector<double> knots_;
  double end_ = 0;
  Axis axis_[2];
};

} // namespace Motion
