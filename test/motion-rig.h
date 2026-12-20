// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
// The simulated rig of run 17: its cubic eye models and mirror records, as
// laneConfig() builds a lane from them, with a 100 V range.
#pragma once

#include <Motion/Lane.h>
#include <Protocol/Limits.h>
#include <algorithm>
#include <cmath>

namespace Rig {

using namespace Motion;
namespace PL = Protocol::Limits;

constexpr double RANGE_V = 100;

// The rig's angle-to-volts cubics (run 17), rad to V.
inline EyeModel rigModel(int eye) {
  const double ax[2][10] = {{205.648, 0, 0, 0, 45.912, 0, 0, 589.268, 0, 14.259},
                            {203.677, 0, 0, 0, 23.900, 0, 0, 598.978, 0, -17.192}};
  const double ay[2][10] = {{-2.833, 0, 0, 225.726, -0.632, 0, 0, -8.117, 670.091, -1.691},
                            {0.801, 0, 0, 226.004, 0.094, 0, 0, 2.357, 670.916, -1.967}};
  EyeModel m;
  m.raw = false;
  for (int i = 0; i < 10; i++) {
    m.a2v.x[i] = float(ax[eye][i]);
    m.a2v.y[i] = float(ay[eye][i]);
  }
  return m;
}

// As laneConfig() builds it from the rig's records: bessel5 at 0.6 per
// setting, 120 Hz baseline, 1000 Hz lifted, a 100 V range.
inline LaneConfig rigConfig(int eye, bool lifted) {
  const double fs[2][2] = {{319.64, 317.71}, {328.67, 327.34}};
  const double qs[2][2] = {{29.65, 27.85}, {28.69, 27.79}};
  LaneConfig c;
  c.eye = eye ? Eye::R : Eye::L;
  c.model = rigModel(eye);
  Mirror::Plant plants[2][2];
  for (int p = 0; p < 2; p++)
    for (int a = 0; a < 2; a++) {
      Mirror::Plant &m = plants[p][a];
      m.filter_corner_hz = (p ? 1000 : PL::BASELINE_FILTER_HZ) * 0.6f;
      m.resonance_hz = float(fs[eye][a]);
      m.q = float(qs[eye][a]);
      m.delay_us = 25;
      m.gain = float(1.0 / 1100 / D_PER_VOLT);
    }
  for (int a = 0; a < 2; a++) {
    c.plant[a] = plants[lifted][a];
    c.spread[a] = {float(fs[eye][a] * 0.98), float(fs[eye][a] * 1.02),
                   float(qs[eye][a] * 0.75), float(qs[eye][a] * 1.25)};
  }
  c.limits.range_d = int16_t(std::floor(RANGE_V * PL::DAC_MAX / (2.0 * PL::DAC_FULL_SCALE_VOLTS)));
  if (lifted)
    c.limits.slew_d_per_ms = std::min<uint32_t>(c.limits.slew_d_per_ms, uint32_t(8 * PL::D_PER_VOLT));
  c.nominal[0] = c.nominal[1] =
      Mirror::nominal(lifted ? PL::LIFTED_FILTER_HZ_MAX : PL::BASELINE_FILTER_HZ);
  c.brake.shaped = lifted;
  c.brake.clamp_d = std::min<int16_t>(baselineLimits().range_d, int16_t(170 * PL::D_PER_VOLT));
  c.brake.decel_d_per_us2 = double(PL::ACCELERATION_D_PER_MS2) / 1e6;
  for (int k = 0; k < 2; k++) {
    const Mirror::Plant &a = plants[1][k];
    const double zeta = 0.5 / a.q, damped = std::sqrt(1 - zeta * zeta);
    const double K = std::exp(-zeta * M_PI / damped);
    if (lifted)
      c.brake.run_us[k] = K / (1 + K) * 0.5 / (a.resonance_hz * 1e-6 * damped);
  }
  return c;
}

} // namespace Rig
