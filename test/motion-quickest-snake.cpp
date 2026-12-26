// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
// An operator's 256-row Mirror Link snake on the rig's lifted lane keeps the
// period asked, whatever that leaves of its turns, and a longer one rings
// less. An extra-insensitive
// shaper keeps the residual it is designed for and widens the band it keeps
// still.
#include "motion-rig.h"
#include <Motion/Lane.h>
#include <cstdio>

using namespace Motion;

static int failures = 0, checks = 0;
#define EXPECT(cond)                                                           \
  do {                                                                         \
    checks++;                                                                  \
    if (!(cond)) {                                                             \
      failures++;                                                              \
      printf("FAIL %s:%d %s\n", __FILE__, __LINE__, #cond);                    \
    }                                                                          \
  } while (0)

constexpr double DEG = 3.14159265358979323846 / 180;
constexpr uint64_t T0 = 7'000'000'000;

static Reference ownerSnake() {
  const Vec2 c{std::atan((765.0 - 720) / 2000), std::atan((590.0 - 540) / 2000)};
  return {Target::angle(c), Shape::snake(256, 5120, 2464, 22571, 1.1 * DEG, 0.97 * DEG), T0};
}

static void kept() {
  const Lane lane(Rig::rigConfig(0, true));
  double before = 1e300;
  for (const uint32_t period : {ownerSnake().shape.period(), 2'400'000u, 3'200'000u}) {
    Reference ref = ownerSnake();
    const double asked = ref.shape.size();
    EXPECT(lane.closest(ref, period) == Fault::None && ref.shape.period() == period);
    std::vector<Shape::Sweep> sweeps;
    Lane::Residual residual;
    EXPECT(lane.sweeps(ref, sweeps, 0, 0, 0, &residual) == Fault::None);
    double valid = 0;
    for (const Shape::Sweep &s : sweeps)
      valid += s.length_us;
    printf("  period %u µs: %.1f %% of its size, row %u µs, valid %.1f %% within %.1f d\n", period,
           100 * ref.shape.size() / asked, ref.shape.raster.row_us, 100 * valid / period,
           residual.error_d);
    EXPECT(valid > 0.3 * period);
    EXPECT(residual.error_d <= std::max(before, 3.0));
    before = residual.error_d;
  }
}

// Rows as far apart as the emitter plays them, and the period with them.
static void pitched() {
  for (const bool modelled : {true, false}) {
    const Lane lane(modelled ? Rig::rigConfig(0, true) : LaneConfig{});
    for (const uint32_t flyback : {22'571u, 30'336u})
      for (const double part : {1.0, 0.5}) {
        Reference ref = ownerSnake();
        ref.shape.raster.flyback_us = flyback;
        ref.shape.raster.pitch_us = ref.shape.raster.stride();
        ref.shape.scale(part);
        const uint32_t period = ref.shape.period();
        const double asked = ref.shape.size();
        EXPECT(lane.closest(ref, period) == Fault::None);
        const Raster &r = ref.shape.raster;
        EXPECT(ref.shape.period() == period && r.stride() == 7584);
        std::vector<Shape::Sweep> sweeps;
        EXPECT(lane.sweeps(ref, sweeps, 0, 0, 0) == Fault::None && sweeps.size() == 256);
        double valid = 0;
        for (const Shape::Sweep &s : sweeps)
          valid += s.length_us;
        printf("  pitch, %s, back %u µs, size %.1f: %.1f %% drawn, row %u µs, valid %.1f %%\n",
               modelled ? "rig" : "ideal", flyback, part, 100 * ref.shape.size() / asked, r.row_us, 100 * valid / period);
        EXPECT(valid > 0.3 * period);
        EXPECT(ref.shape.size() > (part < 1 || !modelled ? 0.999 : 0.85) * asked);
      }
  }
}

static void insensitive() {
  const double hz = 320, q = 29, v = 0.02;
  const Shaper zvd = Shaper::of(2, hz, q), ei = Shaper::of(2, hz, q, v);
  double sum = 0;
  for (int i = 0; i < ei.taps; i++)
    sum += ei.weight[i];
  EXPECT(ei.taps == 3 && std::fabs(sum - 1) < 1e-9);
  EXPECT(std::fabs(ei.residual(hz, q) - v) < 0.005);
  // Its worst residual across a ±15% resonance band is the lower.
  double worst[2] = {};
  for (double off = 0.85; off <= 1.15; off += 0.005) {
    worst[0] = std::max(worst[0], zvd.residual(hz * off, q));
    worst[1] = std::max(worst[1], ei.residual(hz * off, q));
  }
  printf("  ±15%% band: ZVD residual %.3f, EI %.3f\n", worst[0], worst[1]);
  EXPECT(worst[1] < worst[0]);
}

int main() {
  kept();
  pitched();
  insensitive();
  printf("motion-quickest-snake: %d checks, %d failures\n", checks, failures);
  return failures ? 1 : 0;
}
