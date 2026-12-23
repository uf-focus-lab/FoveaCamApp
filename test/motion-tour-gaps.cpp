// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
// A tour's gap rule on the rig's lifted lanes: each window opens `quality`
// times the auto gap, or the manual gap, after the one before closes; at
// quality 0 the windows are back to back, a readout holds them apart and
// names itself, and the predicted distortion grows as the gap shrinks. A ring
// larger than the caps fly is entered and left at the size drawn: its windows
// follow each other within a period and a readout.
#include "motion-rig.h"
#include <Motion/Tour.h>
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

constexpr uint64_t T0 = 7'000'000'000;
constexpr uint32_t DWELL_US = 2000;

struct Flown {
  std::vector<uint64_t> gaps;
  std::vector<Bound> bounds;
  double stray = 0;
};

static Flown fly(Jumps jumps, uint64_t readout = 0) {
  Lane left(Rig::rigConfig(0, true)), right(Rig::rigConfig(1, true));
  left.reset({0, 0}, T0, 1);
  right.reset({0, 0}, T0, 1);
  Tour tour(left, right);
  tour.setReadout({0, readout, readout});
  tour.setJumps(jumps);
  std::vector<Visit> visits(2);
  visits[0] = {0, {Target::direction({-0.02, 0.001}, 900)}, LEFT | RIGHT, 0, DWELL_US};
  visits[1] = {1, {Target::direction({0.02, -0.002}, 900)}, LEFT | RIGHT, 0, DWELL_US};
  tour.start(visits, true, T0);
  for (uint64_t t = T0; t < T0 + 200'000; t += 10'000)
    EXPECT(tour.extend(t + 60'000) == Fault::None);
  Flown out;
  const std::vector<Exposure> x = tour.take();
  for (size_t i = 1; i < x.size(); i++) {
    EXPECT(x[i].jump_us == x[i].window.open_us - x[i - 1].window.close_us);
    out.gaps.push_back(x[i].jump_us);
    out.bounds.push_back(x[i].bound);
  }
  for (const Exposure &e : x)
    out.stray = std::max(out.stray, e.stray_rad);
  return out;
}

static void ringPastCaps() {
  constexpr uint32_t P = 10'000, READOUT = 9000;
  Lane left(Rig::rigConfig(0, true)), right(Rig::rigConfig(1, true));
  Visit v;
  v.ref = {Target::direction({0, 0}), Shape::ellipse({P, 1.5 * 3.14159265358979323846 / 180, 1, 0, false}), T0};
  v.eyes = LEFT | RIGHT;
  v.dwell_us = P;
  v.free_phase = true;
  for (Lane *lane : {&left, &right}) {
    lane->reset({0, 0}, T0, 1);
    Reference drawn = v.ref;
    EXPECT(lane->closest(drawn) == Fault::None);
    EXPECT(drawn.shape.size() < 0.9 * v.ref.shape.size());
    v.shape[lane == &right] = drawn.shape;
  }
  Tour tour(left, right);
  tour.setReadout({0, READOUT, READOUT});
  tour.start({v}, true, T0);
  for (uint64_t t = T0; t < T0 + 400'000; t += 10'000)
    EXPECT(tour.extend(t + 60'000) == Fault::None);
  const std::vector<Exposure> x = tour.take();
  EXPECT(x.size() > 10);
  for (size_t i = 1; i < x.size(); i++)
    EXPECT(x[i].jump_us <= P + READOUT);
  printf("  ring past the caps: %zu windows, last gap %u µs\n", x.size(), x.back().jump_us);
}

int main() {
  ringPastCaps();
  const Flown full = fly({});
  EXPECT(full.gaps.size() > 8);
  const uint64_t settled = full.gaps.back();
  for (const double q : {1.0, 0.5, 0.25, 0.0}) {
    const Flown f = fly({0, q});
    // From the second round on every hop leaves the same way.
    const uint64_t gap = f.gaps.back();
    // Back to back, a camera opens one controller tick past its release.
    EXPECT(gap == (q ? uint64_t(std::llround(q * double(settled))) : Protocol::Limits::TICK_US));
    EXPECT(f.bounds.back() == (q ? Bound::None : Bound::Readout));
    printf("  q %.2f: gap %llu µs of %llu, distortion %.2f mdeg\n", q, (unsigned long long)gap,
           (unsigned long long)settled, f.stray * 180e3 / 3.14159265358979323846);
  }
  EXPECT(fly({0, 0}).stray > fly({0, 0.5}).stray);
  EXPECT(fly({0, 0.5}).stray > full.stray);
  const uint32_t half = uint32_t(settled / 2);
  for (const uint64_t gap : fly({half}).gaps)
    EXPECT(gap == half);
  const Flown read = fly({0, 0}, 700);
  EXPECT(read.gaps.back() == 700 && read.bounds.back() == Bound::Readout);
  printf("motion-tour-gaps: %d checks, %d failures\n", checks, failures);
  return failures ? 1 : 0;
}
