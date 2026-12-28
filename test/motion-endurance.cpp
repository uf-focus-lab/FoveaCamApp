// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
// A reference the lane accepts extends forever: rings streamed the way the
// stream thread does it (small irregular top-ups, splices at arbitrary
// boundaries, amplitude, frequency and phase changes mid-stream) over long
// horizons, every segment checked against the caps as the controller does.
#include "sweep.h"
#include <Motion/Lane.h>
#include <cmath>
#include <cstdio>
#include <random>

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

constexpr double PI = 3.14159265358979323846;
constexpr uint64_t T0 = 1'000'000'000;
constexpr uint64_t RETIRE_US = 50'000;
constexpr uint64_t HEAD_US = 8000;

struct Profile {
  const char *name;
  bool ideal;
  double corner_hz;
};

static LaneConfig config(const Profile &p) {
  LaneConfig c;
  if (!p.ideal)
    for (Mirror::Plant &m : c.plant) {
      m.resonance_hz = 317;
      m.q = 13;
      m.delay_us = 25;
      m.filter_corner_hz = float(p.corner_hz);
    }
  return c;
}

// The controller's queue: replacements splice by sequence number, every
// segment checked from the one before it.
struct Controller {
  Limits limits;
  std::vector<Segment> segments;
  std::vector<uint32_t> seqs;
  bool ok = true;

  void apply(const Replacement &r) {
    if (r.segments.empty())
      return;
    size_t keep = 0;
    while (keep < seqs.size() && seqs[keep] < r.first_seq)
      keep++;
    ok &= seqs.empty() || keep > 0;
    Point16 p0 = keep ? segments[keep - 1].p3() : r.p0;
    Join join = keep ? Join::after(segments[keep - 1]) : Join::rest();
    ok &= p0.x == r.p0.x && p0.y == r.p0.y;
    segments.resize(keep);
    seqs.resize(keep);
    uint32_t seq = r.first_seq;
    for (const Segment &s : r.segments) {
      ok &= check(limits, p0, join, s) == Verdict::Ok;
      p0 = s.p3();
      join = Join::after(s);
      segments.push_back(s);
      seqs.push_back(seq++);
    }
    // Played segments leave the queue.
    if (segments.size() > 8192) {
      segments.erase(segments.begin(), segments.end() - 4096);
      seqs.erase(seqs.begin(), seqs.end() - 4096);
    }
  }
};

static Reference ring(double volts, double hz, uint64_t anchor, Vec2 center = {}) {
  return {Target::angle(center),
          Shape::ellipse({uint32_t(std::lround(1e6 / hz)), volts, 1, 0, false}), anchor};
}

struct Run {
  Fault fault = Fault::None;
  int changes = 0, refused = 0;
  size_t segments = 0;
  bool caps = true;
};

// Streams `seconds` of rings drawn by `pick`, replanning at random moments.
template <class Pick>
static Run stream(const Profile &profile, double seconds, unsigned seed, const Pick &pick) {
  std::mt19937 rng(seed);
  const auto uniform = [&](double lo, double hi) {
    return std::uniform_real_distribution<double>(lo, hi)(rng);
  };
  Lane lane(config(profile));
  Controller controller{lane.config().limits};
  lane.reset({0, 0}, T0, 0);
  Run run;
  double now = T0;
  const auto change = [&] {
    uint64_t at = 0;
    if (lane.splice(uint64_t(now), uint32_t(uniform(2000, 9000)), at) != Fault::None)
      return Fault::Late;
    Reference ref = pick(rng, uint64_t(now));
    lane.closest(ref);
    const Fault f = lane.follow(ref, at);
    if (f != Fault::None)
      run.refused++;
    run.changes++;
    const Fault e = lane.extend(at + HEAD_US);
    controller.apply(lane.take());
    return e;
  };
  run.fault = change();
  double next = now + uniform(2e5, 2e6);
  const double depth = uniform(1e5, 2.5e5);
  while (run.fault == Fault::None && now < T0 + seconds * 1e6) {
    now += uniform(300, 5000);
    if (now > T0 + RETIRE_US)
      lane.retire(uint64_t(now) - RETIRE_US);
    if (now >= next) {
      run.fault = change();
      next = now + uniform(2e5, 2e6);
    } else if (double(lane.tail().t_us) < now + depth * 0.75) {
      run.fault = lane.extend(uint64_t(now + depth * uniform(0.9, 1.1)));
      controller.apply(lane.take());
    }
  }
  run.segments = controller.segments.size();
  run.caps = controller.ok;
  return run;
}

// Largest ring the lane draws at its size at `hz`, in volts.
static double accepted(const Profile &p, double hz) {
  double lo = 0, hi = 200;
  for (int i = 0; i < 40; i++) {
    const double mid = (lo + hi) / 2;
    (Lane(config(p)).drawable(ring(mid, hz, T0)) == Fault::None ? lo : hi) = mid;
  }
  return lo;
}

static void maximum() {
  const Profile ideal{"ideal", true, 0};
  const Limits l = baselineLimits();
  printf("  largest ring, ideal lane, baseline caps (V; sustained 20 s at the largest):\n");
  printf("       Hz | cap-limited  accepted  ratio | faults  refused  segments\n");
  for (const double hz : {10.0, 20.0, 50.0, 100.0, 150.0, 200.0, 300.0, 500.0}) {
    const double w = 2 * PI * hz / 1e6;
    const double cap =
        std::min({l.slew() / w, l.accel() / (w * w), double(l.range_d)}) / D_PER_VOLT;
    const double A = accepted(ideal, hz);
    const Run r = stream(ideal, 20, unsigned(hz), [&](std::mt19937 &rng, uint64_t now) {
      return ring(A, hz, now + rng() % 10'000);
    });
    printf("    %5.0f | %10.2f  %8.2f  %5.3f | %6d  %3d/%-3d  %8zu\n", hz, cap, A, A / cap,
           int(r.fault), r.refused, r.changes, r.segments);
    EXPECT(A >= 0.75 * cap && A <= cap);
    EXPECT(r.fault == Fault::None && r.caps);
  }
}

// The rig's failing sequences: steady 4 V at 100 Hz, 3 V then 4 V, 50 Hz
// then 100 Hz.
static void rig() {
  const Profile ideal{"ideal", true, 0};
  struct Case {
    double a1, f1, a2, f2;
  } cases[] = {{4, 100, 4, 100}, {3, 100, 4, 100}, {4, 50, 4, 100}, {2, 100, 6, 100}};
  // Cut: two of the three seeds.
  const unsigned seeds = fullSweep() ? 3 : 1;
  for (const Case &c : cases)
    for (unsigned seed = 1; seed <= seeds; seed++) {
      int k = 0;
      const Run r = stream(ideal, 60, seed, [&](std::mt19937 &rng, uint64_t now) {
        const bool second = k++ % 2;
        return ring(second ? c.a2 : c.a1, second ? c.f2 : c.f1, now + rng() % 10'000);
      });
      EXPECT(r.fault == Fault::None && r.caps && r.refused == 0);
      if (r.fault != Fault::None)
        printf("    %.0f V %.0f Hz -> %.0f V %.0f Hz seed %u: fault %d\n", c.a1, c.f1, c.a2,
               c.f2, seed, int(r.fault));
    }
  printf("  rig sequences: 4 cases x %u seeds x 60 s\n", seeds);
}

// Random rings, centres, phases and request patterns: whatever the lane
// accepts streams without a fault.
static void property(const Profile &p, double seconds, int runs) {
  int accepted = 0, refused = 0, faults = 0;
  for (int i = 0; i < runs; i++) {
    const Run r = stream(p, seconds, 1000u + unsigned(i), [&](std::mt19937 &rng, uint64_t now) {
      std::uniform_real_distribution<double> u(0, 1);
      const double hz = 5 * std::pow(60.0, u(rng));
      const double w = 2 * PI * hz / 1e6;
      const Limits l = baselineLimits();
      const double cap = std::min(l.slew() / w, l.accel() / (w * w)) / D_PER_VOLT;
      const double volts = std::min(cap * (0.05 + 1.0 * u(rng)), 20.0);
      const Vec2 center{4 * (u(rng) - 0.5), 4 * (u(rng) - 0.5)};
      return ring(volts, hz, now + uint64_t(u(rng) * 1e5), center);
    });
    accepted += r.changes - r.refused;
    refused += r.refused;
    if (r.fault != Fault::None || !r.caps) {
      faults++;
      printf("    %s run %d: fault %d caps %d\n", p.name, i, int(r.fault), int(r.caps));
    }
  }
  printf("  %-11s %d runs x %.0f s: %d requests accepted, %d refused, %d faulted\n", p.name, runs,
         seconds, accepted, refused, faults);
  EXPECT(faults == 0);
  EXPECT(accepted > refused);
}

int main() {
  maximum();
  rig();
  property({"ideal", true, 0}, 60, 6);
  property({"filter-free", false, 0}, 30, 2);
  property({"lifted", false, 3000}, 30, 2);
  printf("motion-endurance: %d checks, %d failures\n", checks, failures);
  return failures ? 1 : 0;
}
