// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
// A tour of one point visit per eye on a track at the range's edge, on the
// rig's lifted lanes, bound as the stream binds samples: every 10 ms a
// sample 20 ms old with the true velocity, checked like setTrack (its coast
// per lane), then spliced a lead ahead, retracked and drawn on. The track
// runs a triangle at about 380 V/s on L (the strip's tri250) whose far end
// lies near L's range. The tour never faults, and the command stays
// inside the range less a stop's room. RUN_S sets the seconds per case,
// VERBOSE=1 prints a fault's lanes.
#include "motion-rig.h"
#include <Motion/Tour.h>
#include <cstdio>
#include <cstdlib>

using namespace Motion;
using namespace Rig;

static const char *name(Fault f) {
  static const char *names[] = {"None", "Duration", "Range", "Slew", "Accel",
                                "Join", "Accuracy", "Late",  "Shape"};
  return names[int(f)];
}

constexpr uint64_t T0 = 3'000'000'000;
constexpr uint32_t T = 12'300, LEAD_US = 5000, FILL_US = 60'000, LATENCY_US = 20'000;

struct Triangle {
  double lo, hi, speed; // rad, rad/s
  double y = 0.02;
  double phase = 0; // fraction of the period at T0
  double period() const { return 2 * (hi - lo) / speed; }
  Vec2 at(double t_us) const {
    double u = (t_us - double(T0)) / 1e6 / period() + phase;
    u -= std::floor(u);
    return {u < 0.5 ? lo + 2 * (hi - lo) * u : hi - 2 * (hi - lo) * (u - 0.5), y};
  }
  Vec2 velocity(double t_us) const {
    double u = (t_us - double(T0)) / 1e6 / period() + phase;
    u -= std::floor(u);
    return {u < 0.5 ? speed : -speed, 0};
  }
};

struct Result {
  Fault fault = Fault::None;
  uint64_t fault_at = 0;
  unsigned refused = 0, samples = 0;
  double peak_v = 0;
  uint64_t rescues = 0;
};

static Result run(const Triangle &tri, const Shape &shape, double seconds) {
  Lane lanes[2] = {Lane(rigConfig(0, true)), Lane(rigConfig(1, true))};
  Track track;
  track.id = 7;
  track.direction = tri.at(double(T0) - LATENCY_US);
  track.velocity = tri.velocity(double(T0) - LATENCY_US);
  track.t_ref_us = T0 - LATENCY_US;
  track.max_age_us = 100'000;
  for (Lane &l : lanes) {
    l.coast(track, shape);
    const Vec2 rest = l.reference({Target::direction(track.direction)}, double(T0));
    l.reset({int16_t(std::lround(rest.x)), int16_t(std::lround(rest.y))}, T0, 0);
  }
  std::vector<Visit> visits;
  for (int e = 0; e < 2; e++) {
    Visit v;
    v.id = uint32_t(e);
    v.ref = {Target::tracked(track), shape};
    v.eyes = e ? RIGHT : LEFT;
    v.dwell_us = T;
    v.pulse_us[1 + e] = T;
    visits.push_back(v);
  }
  Tour tour(lanes[0], lanes[1]);
  tour.setReadout({0, 8640, 8640});
  Result r;
  if ((r.fault = tour.start(visits, true, T0 + LEAD_US)) != Fault::None)
    return r;
  const uint64_t end = T0 + uint64_t(seconds * 1e6);
  uint64_t drawn[2] = {T0, T0};
  for (uint64_t n = T0; n < end; n += 1000) {
    if ((n - T0) % 10'000 == 0 && n > T0) {
      Track m = track;
      m.t_ref_us = n - LATENCY_US;
      m.direction = tri.at(double(m.t_ref_us));
      m.velocity = tri.velocity(double(m.t_ref_us));
      m.max_age_us = 100'000;
      r.samples++;
      bool ok = true;
      for (Lane &l : lanes)
        ok = ok && l.coast(m, shape) == Fault::None;
      for (int e = 0; ok && e < 2; e++) {
        Track ends = m;
        ends.direction = m.at(double(m.t_ref_us) + m.max_age_us + m.brake_us / 2.0);
        for (const Track &t : {m, ends})
          ok = ok && lanes[e].drawable({Target::tracked(t), shape}) == Fault::None;
      }
      if (!ok) {
        r.refused++;
      } else {
        track = m;
        uint64_t at[2];
        for (int e = 0; e < 2; e++)
          lanes[e].splice(n, LEAD_US, at[e]);
        for (int e = 0; e < 2; e++)
          lanes[e].retrack(track, at[e]);
        tour.retarget(track);
      }
    }
    if (const Fault f = tour.extend(n + FILL_US); f != Fault::None && r.fault == Fault::None) {
      r.fault = f;
      r.fault_at = n - T0;
      if (std::getenv("VERBOSE"))
        for (int e = 0; e < 2; e++)
          printf("  %c fault %s, tail +%.1f ms at %.2f V; sample at +%.1f ms coasting %u us\n",
                 e ? 'R' : 'L', name(lanes[e].lastFault()), double(lanes[e].tail().t_us - T0) / 1e3,
                 lanes[e].tail().p.x / D_PER_VOLT, (double(track.t_ref_us) - double(T0)) / 1e3,
                 track.max_age_us);
    }
    for (int e = 0; e < 2; e++) {
      for (const Emitted &s : lanes[e].history())
        if (s.t_us >= drawn[e] && s.t_us < n)
          for (double t = double(s.t_us); t < double(s.t_us + s.segment.duration_us); t += 50)
            r.peak_v = std::max(r.peak_v, peak(lanes[e].at(t)) / D_PER_VOLT);
      drawn[e] = std::max(drawn[e], n);
      lanes[e].take();
      lanes[e].retire(n > T0 + 50'000 ? n - 50'000 : T0);
    }
    tour.take();
  }
  for (const Lane &l : lanes)
    r.rescues += l.holds() + l.relands() + l.slows();
  return r;
}

int main() {
  int failures = 0;
  const double seconds = std::getenv("RUN_S") ? std::atof(std::getenv("RUN_S")) : 1.5;
  const double margin_v = 2;
  struct Case {
    const char *label;
    Triangle tri;
    Shape shape;
  };
  const Case cases[] = {
      {"point, tri 0.65 rad/s to 0.125 rad", {-0.10, 0.125, 0.65}, {}},
      {"point, tri 0.65 rad/s to 0.125 rad, phase 0.25", {-0.10, 0.125, 0.65, 0.02, 0.25}, {}},
      {"point, tri 0.65 rad/s to 0.135 rad", {-0.10, 0.135, 0.65}, {}},
      {"ring 0.017 rad, tri 0.65 rad/s to 0.11 rad", {-0.10, 0.11, 0.65}, Shape::ellipse({T, 0.017, 1, 0, false})},
  };
  for (const Case &c : cases) {
    const Result r = run(c.tri, c.shape, seconds);
    const bool ok = r.fault == Fault::None && r.peak_v <= RANGE_V - margin_v;
    failures += !ok;
    printf("%s %-48s fault %s at +%.1f ms | peak %.2f V | %u of %u samples refused | rescues %llu\n",
           ok ? "pass" : "FAIL", c.label, name(r.fault), double(r.fault_at) / 1e3, r.peak_v, r.refused,
           r.samples, (unsigned long long)r.rescues);
  }
  printf("motion-track-edge: %d failures\n", failures);
  return failures ? 1 : 0;
}
