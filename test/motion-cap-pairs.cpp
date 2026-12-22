// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
// The planner on the rig's lifted lanes at a few slew and acceleration caps:
// a tour of two points, a tour of a moving tracked object and a fixed point
// replanned on every sample, and a raster at its quickest period, which the
// lane then accepts and draws, all without a fault. A segment the caps admit
// only between the roundings of its tangent and least-squares controls is
// fitted.
#include "motion-rig.h"
#include <Motion/Fit.h>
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
constexpr double DEG = 3.14159265358979323846 / 180;
constexpr uint32_t DWELL_US = 2000, SAMPLE_US = 16'667, LEAD_US = 8000, DEPTH_US = 120'000;

struct Caps {
  double slew_v_per_ms, accel_v_per_ms2;
};

static LaneConfig config(int eye, Caps caps) {
  namespace PL = Protocol::Limits;
  LaneConfig c = Rig::rigConfig(eye, true);
  c.limits.slew_d_per_ms = uint32_t(std::lround(caps.slew_v_per_ms * PL::D_PER_VOLT));
  c.limits.accel_d_per_ms2 = uint32_t(std::lround(caps.accel_v_per_ms2 * PL::D_PER_VOLT));
  c.limits.join_d_per_ms = c.limits.accel_d_per_ms2 * PL::TICK_US / 1000;
  return c;
}

struct Flight {
  Lane lanes[2];
  Tour tour;
  explicit Flight(Caps caps) : lanes{Lane(config(0, caps)), Lane(config(1, caps))}, tour(lanes[0], lanes[1]) {
    for (Lane &l : lanes)
      l.reset({0, 0}, T0, 1);
  }
  Fault take() {
    for (Lane &l : lanes) {
      l.take();
      if (l.lastFault() != Fault::None)
        return l.lastFault();
    }
    return Fault::None;
  }
};

static Visit point(uint32_t id, Target target) {
  Visit v;
  v.id = id;
  v.ref.target = target;
  v.dwell_us = DWELL_US;
  return v;
}

static Fault points(Caps caps, size_t &windows) {
  Flight f(caps);
  const std::vector<Visit> visits = {point(0, Target::direction({-0.02, 0.001}, 900)),
                                     point(1, Target::direction({0.02, -0.002}, 900))};
  if (const Fault s = f.tour.start(visits, true, T0); s != Fault::None)
    return s;
  for (uint64_t t = T0; t < T0 + 300'000; t += 10'000)
    if (const Fault e = f.tour.extend(t + 60'000); e != Fault::None)
      return e;
  windows = f.tour.take().size();
  return f.take();
}

// A dot crossing the field at 0.1 rad/s, sampled every frame.
static Track dot(uint64_t t) {
  Track k;
  k.id = 7;
  k.velocity = {0.1, -0.04};
  k.direction = Vec2{-0.03, 0.01} + k.velocity * (double(t - T0) / 1e6);
  k.t_ref_us = t;
  k.max_age_us = 150'000;
  return k;
}

static Fault object(Caps caps, size_t &windows) {
  Flight f(caps);
  Track track = dot(T0);
  for (Lane &l : f.lanes)
    l.coast(track);
  const std::vector<Visit> visits = {point(0, Target::tracked(track)),
                                     point(1, Target::direction({0.01, 0.004}, 900))};
  if (const Fault s = f.tour.start(visits, true, T0); s != Fault::None)
    return s;
  if (const Fault e = f.tour.extend(T0 + DEPTH_US); e != Fault::None)
    return e;
  windows = 0;
  for (uint64_t n = T0 + SAMPLE_US; n < T0 + 600'000; n += SAMPLE_US) {
    windows += f.tour.take().size();
    if (const Fault t = f.take(); t != Fault::None)
      return t;
    track = dot(n);
    uint64_t at[2];
    for (int e = 0; e < 2; e++) {
      f.lanes[e].retire(n - 30'000);
      f.lanes[e].coast(track);
      if (f.lanes[e].splice(n, LEAD_US, at[e]) != Fault::None)
        return Fault::Late;
      f.lanes[e].retrack(track, at[e]);
    }
    f.tour.retarget(track);
    if (const Fault e = f.tour.extend(n + DEPTH_US); e != Fault::None)
      return e;
  }
  return f.take();
}

static Fault raster(Caps caps, uint32_t &period) {
  Lane lane(config(0, caps));
  const Reference snake{Target::angle({0.02, 0.025}),
                        Shape::snake(64, 5120, 2464, 22571, 1.1 * DEG, 0.97 * DEG), T0};
  Reference quickest = snake;
  if (const Fault f = lane.fastest(quickest, Lane::QUICKEST); f != Fault::None)
    return f;
  period = quickest.shape.period();
  Reference asked = snake;
  if (const Fault f = lane.fastest(asked, period); f != Fault::None)
    return f;
  if (asked.shape.period() != period)
    return Fault::Shape;
  const Vec2 start = lane.reference(asked, double(T0));
  lane.reset({int16_t(std::lround(start.x)), int16_t(std::lround(start.y))}, T0, 1);
  if (const Fault f = lane.follow(asked, T0); f != Fault::None)
    return f;
  return lane.extend(T0 + period + 10'000);
}

// A command decelerating at 6 V/ms² less 5 %, joined from a 630 µs segment
// that ends slightly faster than the command.
static void between() {
  struct Path {
    Vec2 at(double t) const { return {3598.97 - 1.3095 * t - 0.5 * 777e-6 * t * t, 0}; }
    double tolerance(double) const { return 1; }
    std::complex<double> pole(int) const { return 0; }
  } path;
  Limits caps = liftedLimits();
  caps.accel_d_per_ms2 = uint32_t(std::lround(6 * Protocol::Limits::D_PER_VOLT));
  Tail tail;
  tail.p = {3598, 0};
  tail.join = {-276, 0, 630};
  std::vector<Segment> out;
  uint16_t hint = 0;
  FitOptions options;
  options.precise = true;
  EXPECT(fit(path, tail, 265, caps, options, out, hint) == Fault::None && out.size() == 1);
}

int main() {
  between();
  const Caps pairs[] = {{8, 8}, {16, 8}, {16, 6}, {16, 4}, {12, 6}};
  for (const Caps &caps : pairs) {
    size_t pointWindows = 0, objectWindows = 0;
    uint32_t period = 0;
    const Fault p = points(caps, pointWindows), o = object(caps, objectWindows),
                r = raster(caps, period);
    printf("  %2.0f V/ms, %.0f V/ms²: points fault %d (%zu windows), object fault %d (%zu windows), "
           "raster fault %d (period %u µs)\n",
           caps.slew_v_per_ms, caps.accel_v_per_ms2, int(p), pointWindows, int(o), objectWindows,
           int(r), period);
    EXPECT(p == Fault::None && pointWindows > 20);
    EXPECT(o == Fault::None && objectWindows > 20);
    EXPECT(r == Fault::None && period > 0);
  }
  printf("motion-cap-pairs: %d checks, %d failures\n", checks, failures);
  return failures ? 1 : 0;
}
