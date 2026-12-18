// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The mirrors as the rig has them, for the firmware tests: per axis a
// fifth-order Bessel driver filter, a pure delay and the mechanical pole
// pair, integrated in double precision by RK4 from the drive the simulated
// DACs held. Written from the transfer functions, not from Motion/Mirror.h.

#pragma once

#include <algorithm>
#include <cmath>
#include <vector>

#include "bench.h"

namespace Plant {

constexpr double PI = 3.14159265358979323846;

struct Params {
  double corner_hz = 0; // 0: no driver filter
  double resonance_hz = 317;
  double q = 13;
  double gain = 1; // rad per d
  double delay_us = 0;
};

struct Axis {
  Params p;
  // Filter states in controllable form, mirror position (d) and rate (d/µs).
  double s[7] = {};

  double wn() const { return 2 * PI * p.corner_hz * 1e-6 / 2.42741070215263; }
  double wr() const { return 2 * PI * p.resonance_hz * 1e-6; }

  void rest(double u) {
    for (double &v : s) v = 0;
    s[0] = u / 945;
    s[5] = u;
  }

  void derivative(const double (&x)[7], double u, double (&d)[7]) const {
    double filtered = u;
    for (double &v : d) v = 0;
    if (p.corner_hz > 0) {
      for (int i = 0; i < 4; i++) d[i] = wn() * x[i + 1];
      d[4] = wn() * (u - 945 * x[0] - 945 * x[1] - 420 * x[2] - 105 * x[3] -
                     15 * x[4]);
      filtered = 945 * x[0];
    }
    d[5] = x[6];
    d[6] = wr() * wr() * (filtered - x[5]) - wr() / p.q * x[6];
  }

  void step(double u, double h) {
    double k[4][7], tmp[7];
    const double w[3] = {0.5, 0.5, 1};
    for (int stage = 0; stage < 4; stage++) {
      for (int i = 0; i < 7; i++)
        tmp[i] = stage ? s[i] + w[stage - 1] * h * k[stage - 1][i] : s[i];
      derivative(tmp, u, k[stage]);
    }
    for (int i = 0; i < 7; i++)
      s[i] += h * (k[0][i] + 2 * k[1][i] + 2 * k[2][i] + k[3][i]) / 6;
  }

  double tilt() const { return p.gain * s[5]; }
  // Ringing amplitude about the tilt a drive held at `u` settles at.
  double amplitude(double u) const {
    return std::hypot(p.gain * (s[5] - u), p.gain * s[6] / wr());
  }
};

// What one DAC axis held: `d[i]` from `at[i]` µs on, 0 before.
struct Drive {
  std::vector<double> at, d;

  double value(double t) const {
    const size_t i = size_t(std::upper_bound(at.begin(), at.end(), t) - at.begin());
    return i == 0 ? 0 : d[i - 1];
  }
  void set(double t, double v) {
    if (!d.empty() && d.back() == v) return;
    at.push_back(t);
    d.push_back(v);
  }
};

// One axis of the DAC writes at or after `from_us`, as the bus applied them.
inline Drive drive(const std::vector<Bench::Write> &writes, uint64_t from_us,
                   uint8_t lane, int axis) {
  Drive out;
  for (const Bench::Write &w : writes)
    if (w.at >= from_us && w.lane == lane)
      out.set(double(w.at), axis ? w.d.y : w.d.x);
  return out;
}

// Largest |tilt| from `now` on with the DAC held at its value then: the
// delay and filter content played out step by step, then the ringing about
// the held tilt, which only decays.
inline double frozen(Axis a, const Drive &u, double now) {
  const double held = u.value(now);
  const double settle =
      a.p.delay_us + (a.p.corner_hz > 0 ? 12 / a.wn() : 0) + 4;
  double peak = std::fabs(a.tilt());
  for (double t = now; t < now + settle; t += 2) {
    a.step(u.value(std::min(t + 1 - a.p.delay_us, now)), 2);
    peak = std::max(peak, std::fabs(a.tilt()));
  }
  return std::max(peak, a.p.gain * std::fabs(held) + a.amplitude(held));
}

struct Trace {
  double peak = 0;     // largest |tilt|
  double frozen = 0;   // largest |tilt| had the DAC been held from a check on
  double released = 0; // largest ringing amplitude about rest: rail dropped
  Axis end;            // state at the end
};

// Plays `u` from rest over [from, until) µs in 1 µs steps. Every `check_us`
// (0: never) also evaluates frozen() there.
inline Trace play(Axis a, const Drive &u, double from, double until,
                  double check_us) {
  Trace t;
  a.rest(u.value(from - a.p.delay_us));
  double next = from;
  for (double time = from; time < until; time += 1) {
    if (check_us > 0 && time >= next) {
      next += check_us;
      t.frozen = std::max(t.frozen, frozen(a, u, time));
    }
    a.step(u.value(time + 0.5 - a.p.delay_us), 1);
    t.peak = std::max(t.peak, std::fabs(a.tilt()));
    t.released = std::max(t.released, a.amplitude(0));
  }
  t.end = a;
  return t;
}

} // namespace Plant
