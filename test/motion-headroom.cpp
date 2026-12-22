// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
// Transient headroom on the rig's lanes at a 170 V range. Off, the planner
// emits what it emitted before the headroom existed: HASH prints a digest of
// every segment of a fixed program set, which must equal what this file
// prints built with -DNO_HEADROOM. On, holds and ends keep to the range while the
// command between them may pass it; the move-time table shows what it buys.
#include "motion-rig.h"
#include <cstdio>
#include <algorithm>
#include <cstdlib>
#include <string>

using namespace Motion;
using namespace Rig;

constexpr uint64_t T0 = 5'000'000'000;
constexpr double RANGE_170 = 170;
// 2° of tilt on the rig's 0.909 mrad/V mirror.
constexpr double TWO_DEG_V = 2 * M_PI / 180 / 0.000909;

static int failures = 0;
#define EXPECT(cond)                                                           \
  do {                                                                         \
    if (!(cond)) {                                                             \
      failures++;                                                              \
      printf("FAIL %s:%d %s\n", __FILE__, __LINE__, #cond);                    \
    }                                                                          \
  } while (0)

struct Caps {
  double headroom_v = 0, slew_v_per_ms = 1000, accel_v_per_ms2 = 8;
};

static LaneConfig config(int eye, bool lifted, const Caps &caps = {}) {
  LaneConfig c = rigConfig(eye, lifted);
  c.limits.range_d = int16_t(RANGE_170 * D_PER_VOLT);
  if (lifted) {
    c.limits.slew_d_per_ms = uint32_t(caps.slew_v_per_ms * D_PER_VOLT);
    c.limits.accel_d_per_ms2 = uint32_t(caps.accel_v_per_ms2 * D_PER_VOLT);
#ifndef NO_HEADROOM
    c.limits.headroom_d = int16_t(caps.headroom_v * D_PER_VOLT);
#endif
  }
  return c;
}

struct Digest {
  uint64_t h = 1469598103934665603ull;
  void add(const void *p, size_t n) {
    for (size_t i = 0; i < n; i++)
      h = (h ^ static_cast<const uint8_t *>(p)[i]) * 1099511628211ull;
  }
  void add(const Replacement &r) {
    add(&r.t_start_us, sizeof r.t_start_us);
    add(&r.p0, sizeof r.p0);
    for (const Segment &s : r.segments)
      add(&s, sizeof s);
  }
};

// Draws `ref` from wherever the lane is at `at` until `span_us` past its
// landing; the largest |command| and the landing go to the caller.
static Fault draw(Lane &lane, const Reference &ref, uint64_t at, uint64_t span_us, Digest *d,
                  double *peak = nullptr, uint64_t *landing = nullptr) {
  if (const Fault f = lane.follow(ref, at); f != Fault::None)
    return f;
  const uint64_t land = std::max<uint64_t>(lane.landing(double(at) + 1), at);
  if (landing)
    *landing = land;
  for (uint64_t t = at + 977; t < land + span_us; t += 977) {
    if (const Fault f = lane.extend(t); f != Fault::None)
      return f;
    const Replacement r = lane.take();
    if (d)
      d->add(r);
    for (const Segment &s : r.segments)
      if (peak)
        *peak = std::max({*peak, double(std::abs(s.p1x)), double(std::abs(s.p2x)),
                          double(std::abs(s.p3x)), double(std::abs(s.p1y)),
                          double(std::abs(s.p2y)), double(std::abs(s.p3y))});
  }
  return Fault::None;
}

// A fixed program set on both eyes and profiles: hops across the range and
// onto its edge, a ring, a line.
static uint64_t programs() {
  Digest d;
  for (int eye = 0; eye < 2; eye++)
    for (int lifted = 0; lifted < 2; lifted++) {
      Lane lane(config(eye, lifted));
      lane.reset({}, T0, 0);
      uint64_t at = T0;
      const Vec2 points[] = {{60, -40}, {-150, 120}, {168, 0}, {0, -169}, {20, 20}};
      for (const Vec2 &p : points) {
        const Fault f = draw(lane, {Target::volts(p)}, at, 30'000, &d);
        d.add(&f, sizeof f);
        at = lane.history().empty() ? at + 60'000 : std::max<uint64_t>(at + 60'000, lane.tail().t_us);
      }
      Reference ring{Target::volts({100, 50})};
      ring.shape = Shape::ellipse({10'000, 20, 1, 0, false});
      ring.phase_anchor_us = at;
      Fault f = draw(lane, ring, at, 40'000, &d);
      d.add(&f, sizeof f);
      at = std::max<uint64_t>(at + 120'000, lane.tail().t_us);
      Reference line{Target::volts({-40, 30})};
      line.shape = Shape::rasterScan(1, 12'000, 0, 8000, 60, 0);
      line.phase_anchor_us = at;
      f = lane.fastest(line);
      d.add(&f, sizeof f);
      if (f == Fault::None)
        f = draw(lane, line, at, 40'000, &d);
      d.add(&f, sizeof f);
    }
  return d.h;
}

#ifndef NO_HEADROOM
// One hop from rest at `from` to `to` on x, L eye, lifted: its transfer
// time and largest command, or a fault.
struct Hop {
  Fault fault = Fault::None;
  double ms = 0, peak_v = 0;
};
static Hop hop(double from, double to, const Caps &caps) {
  Lane lane(config(0, true, caps));
  lane.reset({int16_t(std::lround(from * D_PER_VOLT)), 0}, T0, 0);
  Hop h;
  double peak = 0;
  const Reference ref{Target::volts({to, 0})};
  h.ms = lane.transferTo(ref, T0) / 1000.0;
  h.fault = draw(lane, ref, T0, 20'000, nullptr, &peak);
  h.peak_v = peak / D_PER_VOLT;
  return h;
}

static void table() {
  struct Row {
    const char *name;
    double from, to;
  } rows[] = {
      {"small hop 0 -> 10 V", 0, 10},
      {"small hop 158 -> 168 V", 158, 168},
      {"2 deg hop 0 -> 38 V", 0, TWO_DEG_V},
      {"2 deg hop 130 -> 168 V", 168 - TWO_DEG_V, 168},
      {"full swing -168 -> 168 V", -168, 168},
  };
  struct Column {
    const char *name;
    Caps caps;
  } columns[] = {
      {"limit 8/8", {0, 8, 8}},
      {"ceil +25 8/8", {25, 8, 8}},
      {"limit 1000/8", {0, 1000, 8}},
      {"ceil +25 1000/8", {25, 1000, 8}},
      {"limit 8/100", {0, 8, 100}},
      {"ceil +25 8/100", {25, 8, 100}},
      {"limit 1000/100", {0, 1000, 100}},
      {"ceil +25 1000/100", {25, 1000, 100}},
  };
  printf("move time ms (largest command V); columns: range, slew V/ms / accel V/ms²\n%-26s", "");
  for (const Column &c : columns)
    printf(" %18s", c.name);
  printf("\n");
  const double range_v = int16_t(RANGE_170 * D_PER_VOLT) / D_PER_VOLT;
  for (const Row &r : rows) {
    printf("%-26s", r.name);
    for (const Column &c : columns) {
      const Hop h = hop(r.from, r.to, c.caps);
      if (h.fault != Fault::None) {
        printf(" %18s", "refused");
        continue;
      }
      char cell[32];
      snprintf(cell, sizeof cell, "%.2f (%.1f)", h.ms, h.peak_v);
      printf(" %18s", cell);
      // Within the ceiling, and within the range when it is off.
      EXPECT(h.peak_v <= range_v + c.caps.headroom_v + 1e-9);
    }
    printf("\n");
  }
}

// Ends and holds keep to the range: a follow past it is refused whatever the
// headroom, and so is a ring whose steady drawing passes it.
static void holds() {
  const Caps on{25, 8, 8};
  Lane lane(config(0, true, on));
  lane.reset({}, T0, 0);
  EXPECT(lane.follow({Target::volts({175, 0})}, T0) == Fault::Range);
  Reference ring{Target::volts({160, 0})};
  ring.shape = Shape::ellipse({10'000, 15, 1, 0, false});
  ring.phase_anchor_us = T0;
  EXPECT(lane.drawable(ring) == Fault::Range);
}
#endif

int main() {
  const uint64_t h = programs();
  printf("HASH %016llx\n", (unsigned long long)h);
#ifndef NO_HEADROOM
  // The digest of this file built with -DNO_HEADROOM at the driver's lifted
  // slew (d9d0aa10 at 8 V/ms printed 7d66f41e73a8bae1).
  EXPECT(h == 0xb07b0d70bc14ae3cull);
  holds();
  table();
#endif
  printf("%s\n", failures ? "FAILED" : "OK");
  return failures ? 1 : 0;
}
