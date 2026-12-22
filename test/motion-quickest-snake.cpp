// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
// An operator's 256-row Mirror Link snake on the rig's lifted lane: its
// quickest period is one the lane then accepts, its turns quiet the mirror
// across the record's spread, and its rows hold a sweep. An extra-insensitive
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

static std::vector<Shape::Sweep> sweepsOf(const Lane &lane, const Reference &ref, uint32_t lead_us = 0,
                                          double tolerance_d = 0) {
  std::vector<Shape::Sweep> out;
  EXPECT(lane.sweeps(ref, out, lead_us, tolerance_d) == Fault::None);
  return out;
}

constexpr double DEG = 3.14159265358979323846 / 180;
constexpr uint64_t T0 = 7'000'000'000;

static Reference ownerSnake() {
  const Vec2 c{std::atan((765.0 - 720) / 2000), std::atan((590.0 - 540) / 2000)};
  return {Target::angle(c), Shape::snake(256, 5120, 2464, 22571, 1.1 * DEG, 0.97 * DEG), T0};
}

static double validShare(const Lane &lane, const Reference &ref) {
  double drawn = 0;
  for (const Shape::Sweep &s : sweepsOf(lane, ref))
    drawn += s.length_us;
  return drawn / ref.shape.period();
}

static void quickest() {
  const Lane lane(Rig::rigConfig(0, true));
  Reference fastest = ownerSnake();
  EXPECT(lane.fastest(fastest, Lane::QUICKEST) == Fault::None);
  const uint32_t P = fastest.shape.period();
  const double valid = validShare(lane, fastest);
  printf("  quickest: period %u µs, row %u µs, valid %.1f%%\n", P, fastest.shape.raster.row_us,
         100 * valid);
  EXPECT(P < 2'400'000);
  EXPECT(valid > 0.3);
  // The quickest period is one the lane then accepts, and so is a longer one.
  for (const uint32_t period : {P, P + 100'000, 3'200'000u}) {
    Reference asked = ownerSnake();
    const Fault f = lane.fastest(asked, period);
    printf("  period %u µs: fault %d, period %u µs\n", period, int(f), asked.shape.period());
    EXPECT(f == Fault::None && asked.shape.period() == period);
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
  quickest();
  insensitive();
  printf("motion-quickest-snake: %d checks, %d failures\n", checks, failures);
  return failures ? 1 : 0;
}
