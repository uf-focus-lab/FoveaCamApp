// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
// Arrival checks shared by the firmware and the planner.
#include <Motion/Check.h>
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

static Segment line(uint16_t T, Point16 from, Point16 to) {
  const auto at = [&](int k, int16_t a, int16_t b) {
    return int16_t(a + (b - a) * k / 3);
  };
  return {T,
          at(1, from.x, to.x), at(1, from.y, to.y),
          at(2, from.x, to.x), at(2, from.y, to.y),
          to.x, to.y};
}

int main() {
  const Limits l = baselineLimits();
  EXPECT(l.range_d == 27852);
  EXPECT(l.slew_d_per_ms == 1310 && l.accel_d_per_ms2 == 1310 && l.join_d_per_ms == 65);
  EXPECT(l.slew() == 1.31 && l.accel() == 1.31e-3 && l.join() == 0.065);

  const Point16 o{0, 0};
  // 3 x 100 / 300 = 1 d/us per leg, under 1.31.
  const Segment ok = line(300, o, {300, -300});
  EXPECT(check(l, o, Join::rest(), ok) == Verdict::Join);
  Limits loose = l;
  loose.join_d_per_ms = 2000;
  loose.accel_d_per_ms2 = 1'000'000;
  EXPECT(check(loose, o, Join::rest(), ok) == Verdict::Ok);

  EXPECT(check(l, o, Join::rest(), Segment{0, 0, 0, 0, 0, 0, 0}) == Verdict::Duration);
  Limits shortest = loose;
  shortest.min_duration_us = 50;
  EXPECT(check(shortest, o, Join::rest(), Segment{49, 0, 0, 0, 0, 0, 0}) == Verdict::Duration);
  EXPECT(check(shortest, o, Join::rest(), Segment{50, 0, 0, 0, 0, 0, 0}) == Verdict::Ok);

  const Point16 edge{27852, -27852};
  EXPECT(check(loose, edge, Join::rest(), Segment{1000, 27852, -27852, 27852, -27852, 27852, -27852}) == Verdict::Ok);
  EXPECT(check(loose, edge, Join::rest(), Segment{1000, 27852, -27852, 27852, -27853, 27852, -27852}) == Verdict::Range);
  EXPECT(check(loose, edge, Join::rest(), Segment{1000, 27852, -27852, 27852, -27852, 27853, -27852}) == Verdict::Range);

  // Slew: 3 * 131 / 300 = 1.31, exactly at the cap; one more code is over it.
  Limits exact = loose;
  exact.slew_d_per_ms = 1310;
  EXPECT(check(exact, o, Join::rest(), Segment{300, 131, 0, 262, 0, 393, 0}) == Verdict::Ok);
  EXPECT(check(exact, o, Join::rest(), Segment{300, 131, 0, 263, 0, 394, 0}) == Verdict::Slew);
  EXPECT(check(exact, o, Join::rest(), Segment{300, 0, 0, 0, 132, 0, 132}) == Verdict::Slew);

  // Acceleration: 6 * |0 - 2*0 + 15| / 300^2 = 0.001.
  Limits accel = loose;
  accel.accel_d_per_ms2 = 1000;
  EXPECT(check(accel, o, Join::rest(), Segment{300, 0, 0, 15, 0, 45, 0}) == Verdict::Ok);
  EXPECT(check(accel, o, Join::rest(), Segment{300, 0, 0, 16, 0, 48, 0}) == Verdict::Accel);
  EXPECT(check(accel, o, Join::rest(), Segment{300, 0, 0, 0, 0, 0, 16}) == Verdict::Accel);

  // Join: previous leg 100 over 300 us is 1 d/us; the next starts at 0.9.
  Limits join = loose;
  join.join_d_per_ms = 100;
  const Join moving{100, 0, 300};
  EXPECT(check(join, o, moving, Segment{600, 180, 0, 360, 0, 540, 0}) == Verdict::Ok);
  EXPECT(check(join, o, moving, Segment{600, 179, 0, 360, 0, 540, 0}) == Verdict::Join);
  EXPECT(check(join, o, moving, Segment{600, 180, 1, 360, 0, 540, 0}) == Verdict::Ok);
  EXPECT(check(join, o, moving, Segment{600, 180, 21, 360, 0, 540, 0}) == Verdict::Join);
  EXPECT(check(join, o, Join::rest(), Segment{300, 10, 0, 20, 0, 30, 0}) == Verdict::Ok);
  EXPECT(check(join, o, Join::rest(), Segment{300, 11, 0, 20, 0, 30, 0}) == Verdict::Join);
  EXPECT(!Join::rest().moving() && moving.moving());
  const Join after = Join::after(Segment{250, 0, 0, 7, -3, 10, 2});
  EXPECT(after.dx == 3 && after.dy == 5 && after.duration_us == 250);

  const Segment run[3] = {Segment{300, 100, 0, 200, 0, 300, 0},
                          Segment{300, 400, 0, 500, 0, 600, 0},
                          Segment{300, 700, 0, 800, 0, 1400, 0}};
  unsigned bad = 99;
  EXPECT(checkAll(loose, o, Join{100, 0, 300}, run, 2, &bad) == Verdict::Ok && bad == 99);
  EXPECT(checkAll(loose, o, Join{100, 0, 300}, run, 3, &bad) == Verdict::Slew && bad == 2);

  const Segment s{400, 100, -40, 250, 60, 300, 90};
  const Sample start = evaluate({20, 10}, s, 0), end = evaluate({20, 10}, s, 400);
  EXPECT(start.x == 20 && start.y == 10 && end.x == 300 && end.y == 90);
  EXPECT(std::fabs(start.vx - 3.0f * 80 / 400) < 1e-6f);
  EXPECT(std::fabs(end.vy - 3.0f * 30 / 400) < 1e-6f);
  const Sample mid = evaluate({20, 10}, s, 200);
  EXPECT(std::fabs(mid.x - (20 + 3 * 100 + 3 * 250 + 300) / 8.0f) < 1e-4f);
  EXPECT(evaluate({20, 10}, s, 900).x == 300);

  printf("motion-check: %d checks, %d failures\n", checks, failures);
  return failures ? 1 : 0;
}
