// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
// A lane at rest anywhere inside its range, on the rig's cubic eye models
// and mirror records in both profiles, takes any first program: a follow or
// a one-visit tour of a point, a ring or a fastest line, on volts or on a
// moving track. The call either refuses it, with a named fault, or the lane
// draws it from another splice through its landing and three periods
// without a fault: from its rest, or from a restart whose first plan was
// never drawn before its retry spliced it. A follow then takes it to a point
// from wherever it is on its way. Seeded (SEED, CASES); a failure prints its
// case.
#include "sweep.h"
#include "motion-rig.h"
#include <Motion/Tour.h>
#include <cstdio>
#include <cstdlib>
#include <random>
#include <string>

using namespace Motion;
using namespace Rig;

constexpr uint64_t T0 = 5'000'000'000;
constexpr uint64_t CHECK_SPAN_US = 200'000, HEAD_HORIZON_US = 8000;

const char *name(Fault f) {
  static const char *names[] = {"None", "Duration", "Range", "Slew", "Accel",
                                "Join", "Accuracy", "Late",  "Shape"};
  return names[int(f)];
}

struct Case {
  uint32_t seed;
  bool lifted, tour, tracked, retried;
  int eye;
  enum Kind { Point, Ring, LineX, LineY } shape;
  Vec2 rest_v, target, velocity, then;
  double then_at;
  double amp, period_us;
  uint32_t splice_us;

  std::string text() const {
    static const char *shapes[] = {"point", "ring", "linex", "liney"};
    char b[400];
    snprintf(b, sizeof b,
             "seed %u: %s %c %s %s%s%s from rest (%+.2f, %+.2f) V onto %s (%+.4f, %+.4f) %s amp %.4f "
             "period %.0f µs velocity (%+.3f, %+.3f) rad/s, splice +%u µs, then (%+.2f, %+.2f) V at %.3f",
             seed, lifted ? "lifted" : "baseline", eye ? 'R' : 'L', tour ? "tour" : "follow",
             shapes[shape], tracked ? " tracked" : "", retried ? " (retried)" : "", rest_v.x, rest_v.y,
             tracked ? "track" : "volts", target.x, target.y, tracked ? "rad" : "V", amp,
             period_us, velocity.x, velocity.y, splice_us, then.x, then.y, then_at);
    return b;
  }
};

static Case draw(uint32_t seed) {
  std::mt19937 rng(seed);
  const auto u = [&](double a, double b) { return std::uniform_real_distribution<double>(a, b)(rng); };
  Case c{seed};
  c.lifted = rng() & 1;
  c.tour = rng() & 1;
  c.tracked = rng() % 3 == 0;
  c.retried = rng() % 4 == 0;
  c.eye = int(rng() & 1);
  c.shape = Case::Kind(rng() % 4);
  c.rest_v = {u(-RANGE_V, RANGE_V), u(-RANGE_V, RANGE_V)};
  if (c.tracked) {
    c.target = {u(-0.15, 0.15), u(-0.13, 0.13)};
    const double speed = u(0, 0.15);
    const double heading = u(0, 2 * M_PI);
    c.velocity = {speed * std::cos(heading), speed * std::sin(heading)};
    c.amp = u(0.005, 0.03);
  } else {
    c.target = {u(-RANGE_V, RANGE_V), u(-RANGE_V, RANGE_V)};
    c.amp = u(2, 25);
  }
  c.period_us = u(8000, 20000);
  c.splice_us = uint32_t(u(1000, 60000));
  c.then = {u(-RANGE_V, RANGE_V), u(-RANGE_V, RANGE_V)};
  c.then_at = u(0, 1);
  return c;
}

static Reference referenceOf(const Case &c, uint64_t t_ref) {
  Reference ref;
  if (c.tracked) {
    Track t;
    t.id = 1;
    t.direction = c.target;
    t.velocity = c.velocity;
    t.t_ref_us = t_ref;
    t.max_age_us = 100'000;
    ref.target = Target::tracked(t);
  } else {
    ref.target = Target::volts(c.target);
  }
  switch (c.shape) {
  case Case::Point:
    break;
  case Case::Ring:
    ref.shape = Shape::ellipse({uint32_t(c.period_us), c.amp, 1, 0, false});
    break;
  case Case::LineX:
  case Case::LineY:
    ref.shape = Shape::rasterScan(1, uint32_t(c.period_us), 0, 8000, c.amp, 0);
    ref.shape.raster.axis_rad = c.shape == Case::LineY ? M_PI / 2 : 0;
    break;
  }
  return ref;
}

static Point16 restOf(const Case &c) {
  return {int16_t(std::lround(c.rest_v.x * D_PER_VOLT)), int16_t(std::lround(c.rest_v.y * D_PER_VOLT))};
}

// What the stream's call checks, from the lane's rest: the track's coast,
// the target's reach, the fastest turns, then the program drawn through its
// landing and a period. Fault::None: accepted.
static Fault call(const Case &c, Reference &ref) {
  Lane lane(rigConfig(c.eye, c.lifted));
  lane.reset(restOf(c), T0, 0);
  if (c.tracked && !c.lifted && c.shape >= Case::LineX)
    return Fault::Shape;
  if (c.tracked)
    if (const Fault f = lane.coast(ref.target.track, ref.shape); f != Fault::None)
      return f;
  if (const Fault f = lane.drawable({ref.target}); f != Fault::None)
    return f;
  if (c.shape == Case::Point)
    return Fault::None;
  if (c.shape >= Case::LineX)
    if (const Fault f = lane.closest(ref, 0); f != Fault::None)
      return f;
  if (const Fault f = lane.follow(ref, T0); f != Fault::None)
    return f;
  const uint64_t landed = std::max<uint64_t>(lane.landing(double(T0) + 1), T0);
  return lane.extend(landed + std::min<uint64_t>(ref.shape.period(), CHECK_SPAN_US) +
                     HEAD_HORIZON_US);
}

// The accepted program drawn from the lane's rest at a later splice.
static Fault fly(const Case &c, const Reference &accepted, std::string &where) {
  LaneConfig config = rigConfig(c.eye, c.lifted);
  Lane lane(config), other(rigConfig(1 - c.eye, c.lifted));
  uint64_t at = T0 + c.splice_us;
  lane.reset(restOf(c), at, 0);
  other.reset({}, at, 0);
  Reference ref = accepted;
  if (c.retried) {
    // The restart's own plan was never drawn: the lane rested on until its
    // retry splices it again.
    if (c.tour) {
      Tour first(c.eye ? other : lane, c.eye ? lane : other);
      Visit v;
      v.ref = ref;
      v.eyes = c.eye ? RIGHT : LEFT;
      first.start({v}, true, at);
    } else {
      lane.follow(ref, at);
    }
    uint64_t spliced = 0;
    lane.splice(at + 40'000, 3000, spliced);
    other.splice(at + 40'000, 3000, spliced);
    at = spliced;
  }
  uint64_t until = at + 300'000;
  if (!c.tour) {
    if (const Fault f = lane.follow(ref, at); f != Fault::None) {
      where = "follow at the splice";
      return f;
    }
    until = std::max<uint64_t>(lane.landing(double(at) + 1), at) + 3 * std::max<uint32_t>(ref.shape.period(), 20'000);
    for (uint64_t t = at + 977; t < until + 977; t += 977)
      if (const Fault f = lane.extend(t); f != Fault::None) {
        where = "drawing at +" + std::to_string(t - at) + " µs";
        return f;
      }
    // Then a point, spliced wherever the lane is on its way.
    uint64_t next = 0;
    if (lane.splice(at + uint64_t(c.then_at * double(until - at)), 3000, next) != Fault::None ||
        lane.follow({Target::volts(c.then)}, next) != Fault::None)
      return Fault::None;
    const uint64_t rest = std::max<uint64_t>(lane.landing(double(next) + 1), next) + 20'000;
    for (uint64_t t = next + 977; t < rest + 977; t += 977)
      if (const Fault f = lane.extend(t); f != Fault::None) {
        where = "drawing the point at +" + std::to_string(t - next) + " µs";
        return f;
      }
    return Fault::None;
  }
  Visit v;
  v.ref = ref;
  v.eyes = c.eye ? RIGHT : LEFT;
  v.dwell_us = c.shape >= Case::LineX ? 0 : 12'300;
  v.pulse_us[1 + c.eye] = 12'300;
  v.free_phase = true;
  if (c.shape >= Case::LineX) {
    v.shape[c.eye] = ref.shape;
    std::vector<Shape::Sweep> sweeps;
    if (lane.sweeps(ref, sweeps, 0, 8) == Fault::None && !sweeps.empty())
      v.sweep[c.eye] = sweeps[0];
  }
  Tour tour(c.eye ? other : lane, c.eye ? lane : other);
  if (const Fault f = tour.start({v}, true, at); f != Fault::None) {
    where = "tour start";
    return f;
  }
  for (uint64_t t = at + 977; t < until; t += 977) {
    if (const Fault f = tour.extend(t); f != Fault::None) {
      where = "touring at +" + std::to_string(t - at) + " µs";
      return f;
    }
  }
  return Fault::None;
}

int main() {
  const uint32_t first = std::getenv("SEED") ? uint32_t(std::atoi(std::getenv("SEED"))) : 1;
  // Cut: half of the drawn cases.
  const int cases = std::getenv("CASES") ? std::atoi(std::getenv("CASES")) : fullSweep() ? 64 : 32;
  int failures = 0, refused[9] = {}, flown = 0;
  for (int k = 0; k < cases; k++) {
    const Case c = draw(first + uint32_t(k));
    Reference ref = referenceOf(c, T0);
    if (const Fault f = call(c, ref); f != Fault::None) {
      refused[int(f)]++;
      if (std::getenv("VERBOSE"))
        printf("  refused %s: %s\n", name(f), c.text().c_str());
      continue;
    }
    std::string where;
    Reference later = referenceOf(c, T0 + c.splice_us);
    later.shape = ref.shape;
    if (c.tracked)
      if (const Fault f = Lane(rigConfig(c.eye, c.lifted)).coast(later.target.track, later.shape);
          f != Fault::None) {
        refused[int(f)]++;
        continue;
      }
    if (const Fault f = fly(c, later, where); f != Fault::None) {
      failures++;
      printf("FAIL %s at runtime (%s): %s\n", name(f), where.c_str(), c.text().c_str());
      continue;
    }
    flown++;
  }
  printf("motion-rest-anywhere: %d flown, refused at the call:", flown);
  for (int f = 1; f < 9; f++)
    if (refused[f])
      printf(" %s %d", name(Fault(f)), refused[f]);
  printf("; %d failures\n", failures);
  return failures ? 1 : 0;
}
