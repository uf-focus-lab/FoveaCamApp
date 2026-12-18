// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

// Normalised transfer shapes on u in [0, 1].

namespace Motion {

inline double clamp01(double u) { return u < 0 ? 0 : u > 1 ? 1 : u; }

// Quintic with zero velocity and acceleration at both ends.
inline double smoothStep(double u) {
  return u * u * u * (10 - 15 * u + 6 * u * u);
}

// Integral of smoothStep; contributes half the span at u = 1.
inline double integratedStep(double u) {
  return u * u * u * u * (2.5 - 3 * u + u * u);
}

// Unit initial slope; zero position, velocity and acceleration at u = 1 and
// zero acceleration at u = 0.
inline double launchBasis(double u) {
  const double u3 = u * u * u;
  return u - 6 * u3 + 8 * u3 * u - 3 * u3 * u * u;
}

// Progress from 0 to 1. A calibrated ramp accelerates into a cruise at
// constant velocity; without one, short moves keep the plain smoothStep.
struct Transfer {
  double cruise = 0, ramp = 0;

  static Transfer of(double duration_us, double ramp_us) {
    if (ramp_us > 0)
      return {1, ramp_us / duration_us < 0.4 ? ramp_us / duration_us : 0.4};
    const double ramp = 12000 / duration_us < 0.3 ? 12000 / duration_us : 0.3;
    return {smoothStep(clamp01((duration_us - 30000) / 30000)), ramp};
  }

  double operator()(double u) const {
    const double smooth = smoothStep(u);
    if (cruise == 0)
      return smooth;
    auto distance = [&](double v) {
      return (v < ramp ? ramp * integratedStep(v / ramp) : v - ramp / 2) /
             (1 - ramp);
    };
    const double traveling = u <= 0.5 ? distance(u) : 1 - distance(1 - u);
    return smooth + cruise * (traveling - smooth);
  }
};

} // namespace Motion
