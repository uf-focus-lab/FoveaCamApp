// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
// Range on every path a track moves a lane by, on the rig's lifted lanes: a
// coast is shortened for the shape drawn on the track, not only its centre,
// and a sample inside an exposure window, its old position at the new
// velocity, brakes within the range too.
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
constexpr double RING_RAD = 0.017;

static Track heading(Vec2 at, Vec2 velocity, uint64_t t_ref) {
  Track t;
  t.id = 3;
  t.direction = at;
  t.velocity = velocity;
  t.t_ref_us = t_ref;
  t.max_age_us = 400'000;
  return t;
}

// The farthest command, d, of `shape` around the track wherever its coast
// and brake carry it.
static double farthest(const Lane &lane, const Track &t, const Shape &shape) {
  double out = 0;
  const double end = double(t.t_ref_us) + t.max_age_us + t.brake_us;
  for (double at = double(t.t_ref_us); at <= end; at += 1000) {
    const Target here = Target::direction(t.at(at));
    for (int k = 0; k < 64; k++)
      out = std::max(out, peak(lane.reference({here, shape, 0}, shape.period() * k / 64.0)));
  }
  return out;
}

static void shapedCoast() {
  const Lane lane(rigConfig(0, true));
  const double range = lane.config().limits.range_d;
  const Shape ring = Shape::ellipse({12'300, RING_RAD, 1, 0, false});
  // Toward +x at 0.2 rad/s from 40 V inside the edge.
  Track centre = heading({0.08, 0.02}, {0.2, 0}, T0), shaped = centre;
  EXPECT(lane.coast(centre) == Fault::None);
  EXPECT(lane.coast(shaped, ring) == Fault::None);
  printf("  coast for the centre %u µs, with a %.3f rad ring %u µs\n", centre.max_age_us, RING_RAD,
         shaped.max_age_us);
  EXPECT(shaped.max_age_us < centre.max_age_us);
  EXPECT(farthest(lane, centre, ring) > range);
  EXPECT(farthest(lane, shaped, ring) <= range);
  // A ring that already leaves the range where it is sampled is refused.
  Track edge = heading({0.135, 0.02}, {0.1, 0}, T0);
  EXPECT(lane.coast(edge) == Fault::None);
  EXPECT(lane.coast(edge, ring) == Fault::Range);
}

// A lane following a track inside a window takes a sample measured farther
// in and faster: the sample's own coast brakes within the range, but the
// hybrid the lane keeps until the window closes, the old position at the
// new velocity, must brake within it too.
static void windowSample() {
  Lane lane(rigConfig(0, true));
  const double range = lane.config().limits.range_d;
  Track moving = heading({0.03, 0.02}, {0.4, 0}, T0);
  EXPECT(lane.coast(moving) == Fault::None);
  const Vec2 rest = lane.reference({Target::tracked(moving)}, double(T0));
  lane.reset({int16_t(std::lround(rest.x)), int16_t(std::lround(rest.y))}, T0, 0);
  EXPECT(lane.follow({Target::tracked(moving)}, T0) == Fault::None);
  EXPECT(lane.extend(T0 + 50'000) == Fault::None);
  const Window w{T0 + 60'000, T0 + 400'000};
  lane.expose(w);
  const uint64_t measured = T0 + 65'000, splice = T0 + 66'000;
  Track fast = heading(moving.at(double(measured)) - Vec2{0.02, 0}, {0.5, 0}, measured);
  fast.max_age_us = 1'000'000;
  EXPECT(lane.coast(fast) == Fault::None);
  EXPECT(farthest(lane, update(moving, fast, splice, &w).now, {}) > range);
  lane.retrack(fast, splice);
  Fault f = Fault::None;
  double worst = 0;
  for (uint64_t t = T0 + 50'977; t < T0 + 500'000 && f == Fault::None; t += 977) {
    f = lane.extend(t);
    for (uint64_t q = t - 977; q < t; q += 50)
      worst = std::max(worst, peak(lane.at(double(q))));
  }
  printf("  window sample: fault %d, farthest command %.2f V of %.2f V, rescues %llu\n", int(f),
         worst / D_PER_VOLT, range / D_PER_VOLT,
         (unsigned long long)(lane.holds() + lane.relands() + lane.slows()));
  EXPECT(f == Fault::None);
  EXPECT(worst <= range);
  EXPECT(lane.holds() + lane.relands() + lane.slows() == 0);
}

int main() {
  shapedCoast();
  windowSample();
  printf("motion-track-range: %d checks, %d failures\n", checks, failures);
  return failures ? 1 : 0;
}
