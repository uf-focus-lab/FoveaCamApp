// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
// A track sample moves no window the lane has left for: over every exposure
// window of a tour on a noisy track, the mirror stays on the one path the
// window opened on, whenever in the visit the samples land. The visits
// after it take the samples up. SECONDS sets the run per case.
#include "sweep.h"
#include "motion-rig.h"
#include <Motion/Tour.h>
#include <algorithm>
#include <cstdio>
#include <cstdlib>
#include <vector>

using namespace Motion;
using namespace Rig;

namespace {

constexpr uint64_t T0 = 5'000'000'000;
constexpr double DEG = M_PI / 180;
constexpr uint32_t LEAD_US = 8000, HEAD_US = 8000, DEPTH_US = 120'000, LATENCY_US = 20'000;
constexpr uint32_t CODE_US = 20'000, OBJECT_US = 2000, READOUT_US = 9000;
constexpr uint64_t STEP_US = 200;
// The planner's scan tolerance, about half a fovea pixel.
constexpr double KEPT_D = 3;
// A sample is taken up by the visits this long after it, at the latest.
constexpr uint32_t STALE_US = 100'000;

struct Case {
  const char *name;
  bool strip;
  double noise_rad;
  // rad/s along x, reversed every 200 ms.
  double speed;
  uint32_t sample_us;
};

struct Result {
  Fault fault = Fault::None;
  int windows = 0, bent = 0;
  double worst_d = 0;
  double stalest_us = 0;
  std::vector<double> ages;
};

double noise(uint32_t &seed) {
  seed = seed * 1103515245u + 12345u;
  return double(seed >> 8) / double(1u << 23) - 1;
}

struct Run {
  const Case &c;
  Lane lanes[2] = {Lane(rigConfig(0, true)), Lane(rigConfig(1, true))};
  Tour tour{lanes[0], lanes[1]};
  Track track;
  uint32_t seed = 11;
  std::vector<Window> windows;
  Result r;

  explicit Run(const Case &c) : c(c) {
    for (Lane &l : lanes)
      l.setScanTurns(false);
  }

  void sample(uint64_t n) {
    const double s = double(n - T0) / 1e6, leg = 0.2;
    const double u = std::fmod(s, 2 * leg), side = u < leg ? 1 : -1;
    const double x = c.speed * (u < leg ? u : 2 * leg - u);
    track.id = 7;
    track.direction = {-0.0218 + x + c.noise_rad * noise(seed), 0.014 + c.noise_rad * noise(seed)};
    track.velocity = {side * c.speed + 20 * c.noise_rad * noise(seed), 20 * c.noise_rad * noise(seed)};
    track.t_ref_us = n - LATENCY_US;
    track.max_age_us = 150'000;
  }

  Visit visit() {
    Visit v;
    v.id = 1;
    v.cameras = 6;
    v.free_phase = true;
    v.ref.target = Target::tracked(track);
    v.dwell_us = c.strip ? CODE_US : OBJECT_US;
    v.pulse_us[1] = v.pulse_us[2] = v.dwell_us;
    if (!c.strip)
      return v;
    v.code_period_us = v.deadline_us = CODE_US;
    v.code_anchor_us = v.ref.phase_anchor_us = T0;
    v.ref.shape = Shape::rasterScan(1, CODE_US, 0, 8000, 0.6 * DEG, 0);
    v.ref.shape.raster.axis_rad = 90 * DEG;
    for (int e = 0; e < 2; e++) {
      Reference ref = v.ref;
      const Lane lane(lanes[e].config());
      lane.closest(ref, 0);
      v.shape[e] = ref.shape;
      std::vector<Shape::Sweep> sweeps;
      if (lane.sweeps(ref, sweeps, 0, 0, CODE_US) == Fault::None && !sweeps.empty())
        v.sweep[e] = sweeps[0];
    }
    return v;
  }

  void extend(uint64_t until) {
    if (const Fault f = tour.extend(until); f != Fault::None && r.fault == Fault::None)
      r.fault = f;
    for (Lane &l : lanes)
      l.take();
    for (const Exposure &x : tour.take())
      if (!x.skipped)
        windows.push_back(x.window);
  }

  Result run(double seconds) {
    sample(T0);
    for (int e = 0; e < 2; e++) {
      const Vec2 p = lanes[e].reference({Target::tracked(track)}, double(T0));
      lanes[e].reset({int16_t(std::lround(p.x)), int16_t(std::lround(p.y))}, T0, 0);
    }
    tour.setReadout({0, READOUT_US, READOUT_US});
    r.fault = tour.start({visit()}, true, T0 + LEAD_US);
    // What each eye drew in the open window: the reference it opened on.
    std::optional<Reference> opened[2];
    double off[2] = {0, 0};
    size_t next = 0;
    uint64_t next_sample = T0 + c.sample_us;
    for (uint64_t n = T0; n < T0 + uint64_t(seconds * 1e6) && r.fault == Fault::None; n += STEP_US) {
      if (n >= next_sample) {
        next_sample += c.sample_us;
        sample(n);
        uint64_t at[2];
        for (int e = 0; e < 2; e++) {
          lanes[e].splice(n, LEAD_US, at[e]);
          lanes[e].retrack(track, at[e]);
        }
        tour.retarget(track);
        extend(std::max(at[0], at[1]) + HEAD_US);
      }
      if ((n - T0) % 2000 == 0) {
        extend(n + DEPTH_US);
        for (Lane &l : lanes)
          l.retire(n > T0 + 50'000 ? n - 50'000 : T0);
      }
      while (next < windows.size() && windows[next].close_us < n) {
        for (int e = 0; e < 2; e++) {
          if (!opened[e])
            continue;
          r.windows++;
          r.bent += off[e] > KEPT_D;
          r.worst_d = std::max(r.worst_d, off[e]);
          const Track &t = opened[e]->target.track;
          r.stalest_us = std::max(r.stalest_us, double(windows[next].open_us) - double(t.t_ref_us));
          r.ages.push_back(double(windows[next].open_us) - double(t.t_ref_us));
          opened[e].reset();
          off[e] = 0;
        }
        next++;
      }
      if (next >= windows.size() || n < windows[next].open_us)
        continue;
      for (int e = 0; e < 2; e++) {
        if (!opened[e])
          opened[e] = lanes[e].following(n);
        off[e] = std::max(off[e], peak(lanes[e].mirror(double(n)) - lanes[e].reference(*opened[e], double(n))));
      }
    }
    return r;
  }
};

} // namespace

int main() {
  // Cut: the second half of each run.
  const double seconds = std::getenv("SECONDS") ? std::atof(std::getenv("SECONDS")) : fullSweep() ? 4 : 2;
  const Case cases[] = {
      {"strip, still track at 60 Hz", true, 20e-6, 0, 16'600},
      {"strip, still track at 100 Hz", true, 20e-6, 0, 10'200},
      {"strip, 0.05 rad/s", true, 20e-6, 0.05, 16'600},
      {"object, still track", false, 20e-6, 0, 16'600},
      {"object, 0.05 rad/s", false, 20e-6, 0.05, 16'600},
  };
  int failures = 0;
  for (const Case &c : cases) {
    const Result r = Run(c).run(seconds);
    const bool ok = r.fault == Fault::None && r.windows > 90 && !r.bent && r.stalest_us <= STALE_US;
    failures += !ok;
    std::vector<double> ages = r.ages;
    std::sort(ages.begin(), ages.end());
    const auto age = [&](double q) { return ages.empty() ? 0 : ages[size_t(q * double(ages.size() - 1))] / 1e3; };
    printf("%s %-30s fault %d | %d windows, %d off their path, worst %.1f d | sample age median %.1f, 95 %% %.1f, most %.1f ms\n",
           ok ? "ok  " : "FAIL", c.name, int(r.fault), r.windows, r.bent, r.worst_d, age(0.5), age(0.95), r.stalest_us / 1e3);
  }
  return failures ? 1 : 0;
}
