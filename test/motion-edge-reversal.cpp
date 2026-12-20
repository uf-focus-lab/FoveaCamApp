// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
// A baseline lane under the rig's mirror records, its range 20 V as test 88
// sets it, carried toward the edge by a transfer onto a still track sample
// near it, while a sample 1.5 to 3.5 V farther in arrives: the lane turns
// onto it without a plan fault, its commands within the range. A blend that
// rode the range at speed left no segment the next sample could start with:
// its control points crossed the range however it turned (Range, the lane
// stopped, as in test 88's "track hold").
#include "motion-rig.h"
#include <cstdio>

using namespace Motion;
using namespace Rig;

static int failures = 0, checks = 0;
#define EXPECT(cond)                                                           \
  do {                                                                         \
    checks++;                                                                  \
    if (!(cond)) {                                                             \
      failures++;                                                              \
      printf("FAIL %s:%d %s\n", __FILE__, __LINE__, #cond);                    \
    }                                                                          \
  } while (0)

constexpr uint64_t T0 = 7'000'000'000;
constexpr double EDGE_RANGE_V = 20, ROW_V = 13.9, INSIDE_V = 16.5;

static Track still(double volts, uint64_t t_ref) {
  Track t;
  t.id = 11;
  t.direction = {volts, ROW_V};
  t.t_ref_us = t_ref;
  t.max_age_us = 500'000;
  return t;
}

// Fault of a lane flying from `startV` toward a sample at `edgeV`, `afterUs`
// before one at INSIDE_V arrives; its farthest command in `worst`, d.
static Fault reversal(double startV, double edgeV, uint64_t afterUs, double &worst) {
  LaneConfig c = rigConfig(0, false);
  c.model = EyeModel{};
  c.limits.range_d = int16_t(std::floor(EDGE_RANGE_V * D_PER_VOLT));
  Lane lane(c);
  lane.reset({int16_t(std::lround(startV * D_PER_VOLT)), int16_t(std::lround(ROW_V * D_PER_VOLT))},
             T0, 0);
  if (const Fault f = lane.follow({Target::tracked(still(edgeV, T0))}, T0); f != Fault::None)
    return f;
  Fault f = Fault::None;
  bool turned = false;
  worst = 0;
  // Drawn and taken in steps, as the stream thread does.
  for (uint64_t t = T0 + 977; t < T0 + 200'000 && f == Fault::None; t += 977) {
    if (!turned && t >= T0 + afterUs) {
      lane.retrack(still(INSIDE_V, t), t);
      turned = true;
    }
    f = lane.extend(t);
    const Replacement r = lane.take();
    Point16 p = r.p0;
    for (const Segment &s : r.segments) {
      for (const int16_t x : {s.p1x, s.p2x, s.p3x})
        worst = std::max(worst, double(std::abs(int(x))));
      p = s.p3();
    }
    (void)p;
  }
  return f;
}

int main() {
  const double range = std::floor(EDGE_RANGE_V * D_PER_VOLT);
  int faulted = 0, cases = 0;
  double farthest = 0;
  for (double startV : {10.0, 15.0, 18.0})
    for (double edgeV : {19.0, 19.5, 19.8})
      for (uint64_t after = 2000; after <= 12000; after += 1000) {
        double worst = 0;
        const Fault f = reversal(startV, edgeV, after, worst);
        cases++;
        farthest = std::max(farthest, worst);
        if (f != Fault::None) {
          faulted++;
          printf("  from %.1f V toward %.1f V, turned after %llu µs: fault %d\n", startV, edgeV,
                 (unsigned long long)after, int(f));
        }
      }
  printf("  %d of %d reversals faulted; farthest control point %.0f d of %.0f d\n", faulted, cases,
         farthest, range);
  EXPECT(faulted == 0);
  EXPECT(farthest <= range);
  printf("motion-edge-reversal: %d checks, %d failures\n", checks, failures);
  return failures ? 1 : 0;
}
