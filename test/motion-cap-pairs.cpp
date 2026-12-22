// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
// The planner on the rig's lifted lanes at a few slew and acceleration caps:
// a tour of two points, a tour of a moving tracked object and a fixed point
// replanned on every sample, and a raster at its quickest period, which the
// lane then accepts and draws, and MirrorLink's zigzag on the MirrorLink rig's
// eyes, whose quickest period holds sweeps, all without a fault. A segment
// the caps admit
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

// The MirrorLink rig's eye models (core/test/fixtures/mirror-link-rig-eye-models.json).
static EyeModel mirrorLinkEye(int eye) {
  const double a2v_x[2][10] = {{4922.404664568754, 41.18177843716589, -478.27464474941456, 4.730605548289902, 24.706257932388386, -21.893399189892133, 302.23779133936256, 916.938935209564, 2.199647801368563, -0.5373263832365243},
                                {5003.2410209595755, 52.817933063235415, -490.04255736055615, 48.100853752445296, -32.908174090529705, -14.8299596624319, -322.09743150076116, 935.372056243786, 1.8371621774409774, -0.1542066712966819}};
  const double a2v_y[2][10] = {{13.136349318283937, -282.1040592861764, -270.7680115394001, 7371.956784178224, 2.6190061682180037, -383.6883936463766, 34.21632447077673, -9.747140268619912, 1028.9541298587708, 0.8797715631107047},
                                {11.187362492527184, -297.9645037521589, 13.219610509650273, 7551.778608963304, -8.44566571974181, 412.92685258974285, -31.050531284874626, -1.4972529957896639, 1056.4998249592097, -0.9808839501124592}};
  const double v2a_x[2][10] = {{-4.545065452930047e-09, 1.925629920026479e-11, 1.764176643380873e-10, 2.4007672439077156e-11, 9.485274686275366e-09, 1.236850474368389e-08, -2.1195618540458257e-07, 0.001079855355118851, -2.146505981844496e-06, 9.636163101414857e-05},
                                {-4.272942672307763e-09, 7.52988892975158e-12, 1.5296449557813206e-10, -1.4752885959590543e-11, -5.661751516377537e-09, 1.0273520711406676e-08, 2.0976621842447195e-07, 0.0010588156272895665, -1.4948871082449358e-06, 0.0006375588447247235}};
  const double v2a_y[2][10] = {{-5.0252537533331503e-11, 2.8767025762893927e-10, 1.4781858373980946e-11, -4.2393039956336825e-09, 2.1818122733079682e-10, 2.5529657907305177e-07, -8.930649015005984e-09, 1.0049847407379244e-05, 0.0009610827631868636, -0.0008674799609855833},
                                {-1.4855217872289343e-11, 2.646445883269167e-10, -1.2919358845951215e-11, -3.937787834116025e-09, 8.267358823349903e-09, -2.585316850122085e-07, 6.460478331976072e-09, 1.008139076145594e-06, 0.0009362221584173561, 0.0009177280220365578}};
  EyeModel m;
  m.raw = false;
  for (int i = 0; i < 10; i++) {
    m.a2v.x[i] = float(a2v_x[eye][i]);
    m.a2v.y[i] = float(a2v_y[eye][i]);
    m.v2a.x[i] = float(v2a_x[eye][i]);
    m.v2a.y[i] = float(v2a_y[eye][i]);
  }
  return m;
}

// MirrorLink's zigzag on the rig's eye at its scan call: the owner's snake,
// no faster than asked, then its sweeps judged.
static Fault zigzag(Caps caps, int eye, double amp_deg, double amp_y_deg, uint32_t &period) {
  LaneConfig c = config(eye, caps);
  c.model = mirrorLinkEye(eye);
  const Lane lane(c);
  constexpr uint32_t OWNER_PERIOD_US = 256 * (5120 + 2464) + 22571;
  Reference ref{Target::angle({std::atan(45.0 / 2000), std::atan(50.0 / 2000)}),
                Shape::snake(256, 5120, 2464, 22571, amp_deg * DEG, amp_y_deg * DEG), T0};
  Reference quickest = ref;
  if (const Fault f = lane.fastest(quickest, Lane::QUICKEST); f != Fault::None)
    return f;
  if (quickest.shape.period() >= OWNER_PERIOD_US)
    ref = quickest;
  else if (const Fault f = lane.fastest(ref, OWNER_PERIOD_US); f != Fault::None)
    return f;
  period = ref.shape.period();
  const std::vector<Shape::Sweep> sweeps = lane.sweeps(ref);
  bool any = false;
  for (const Shape::Sweep &w : sweeps)
    any = any || w.length_us > 0;
  return any ? Fault::None : Fault::Accuracy;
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
    for (int eye = 0; eye < 2; eye++)
      for (const double amp : {1.1, 2.0}) {
        uint32_t zigzagPeriod = 0;
        const Fault z = zigzag(caps, eye, amp, amp == 2.0 ? 2.0 : 0.97, zigzagPeriod);
        printf("    %s zigzag %.1f°: fault %d (period %u µs)\n", eye ? "R" : "L", amp, int(z), zigzagPeriod);
        EXPECT(z == Fault::None);
      }
  }
  printf("motion-cap-pairs: %d checks, %d failures\n", checks, failures);
  return failures ? 1 : 0;
}
