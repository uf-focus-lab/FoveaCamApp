// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
// What one period of each scan the apps draw takes of the controller's ring,
// and whether a period repeats segment for segment: what a looped program
// would hold. spec: docs/proposals/motion-loop-and-searches.md
#include "motion-rig.h"
#include <Motion/Lane.h>
#include <Protocol/Limits.h>
#include <chrono>
#include <cstdio>
#include <cstring>

using namespace Motion;

static int failures = 0;
#define EXPECT(cond, name)                                                     \
  if (!(cond)) {                                                               \
    failures++;                                                                \
    printf("FAIL %s: %s\n", name, #cond);                                      \
  }

constexpr double DEG = 3.14159265358979323846 / 180;
constexpr uint64_t T0 = 7'000'000'000;

struct Scan {
  const char *name;
  Shape shape;
  // The period asked of minimum-time turns; none for the shape as it is.
  std::optional<uint32_t> fastestUs;
  // Shape periods a frame spans.
  int frames = 1;
};

static Shape ellipse(uint32_t hz, double ampDeg) {
  Ring r{};
  r.amp_rad = ampDeg * DEG;
  r.ratio = 1;
  r.period_us = 1'000'000 / hz;
  return Shape::ellipse(r);
}

static void measure(const Scan &scan, bool lifted) {
  Lane lane(Rig::rigConfig(0, lifted));
  Reference ref{Target::angle({0, 0}), scan.shape, T0};
  const auto start = std::chrono::steady_clock::now();
  if (const Fault f = lane.closest(ref, scan.fastestUs); f != Fault::None) {
    printf("  %-26s %-8s refused\n", scan.name, lifted ? "lifted" : "baseline");
    return;
  }
  std::vector<Shape::Sweep> sweeps;
  EXPECT(lane.sweeps(ref, sweeps) == Fault::None, scan.name);
  const double foundMs = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - start).count();
  const uint64_t period = uint64_t(ref.shape.period()) * scan.frames;
  lane.reset({0, 0}, T0, 1);
  EXPECT(lane.follow(ref, T0) == Fault::None, scan.name);
  std::vector<Emitted> drawn;
  for (uint64_t at = T0; at < T0 + 4 * period;) {
    EXPECT(lane.extend(at += 200'000) == Fault::None, scan.name);
    const uint64_t kept = drawn.empty() ? 0 : drawn.back().t_us + 1;
    for (const Emitted &e : lane.history())
      if (e.t_us >= kept)
        drawn.push_back(e);
    lane.retire(at - 200'000);
  }
  // Settled, whole periods from a boundary on.
  std::vector<std::vector<Emitted>> frames(2);
  for (const Emitted &e : drawn)
    for (int k = 0; k < 2; k++)
      if (const uint64_t from = T0 + (k + 1) * period; e.t_us >= from && e.t_us < from + period)
        frames[k].push_back(e);
  const auto &a = frames[0], &b = frames[1];
  bool aligned = !a.empty() && a.front().t_us == T0 + period;
  bool same = a.size() == b.size();
  int off = 0;
  for (size_t i = 0; same && i < a.size(); i++) {
    const Segment &s = a[i].segment, &t = b[i].segment;
    same = b[i].t_us - a[i].t_us == period && s.duration_us == t.duration_us;
    off = std::max({off, std::abs(s.p3().x - t.p3().x), std::abs(s.p3().y - t.p3().y)});
  }
  const size_t most = std::max(a.size(), b.size());
  printf("  %-26s %-8s %8.1f ms %5zu segments, %4.1f %% of the ring, %6.0f/s; %s%s; found in %.0f ms\n", scan.name,
         lifted ? "lifted" : "baseline", period / 1e3, most,
         100.0 * most / Protocol::Limits::LANE_SEGMENTS, most * 1e6 / period,
         same ? "repeats its durations" : "cuts each period differently",
         same ? (", ends within " + std::to_string(off) + " d" + (aligned ? "" : ", not cut at the period")).c_str() : "",
         foundMs);
  EXPECT(most < Protocol::Limits::LANE_SEGMENTS, scan.name);
}

// Laps repeated against the same scan fitted all along: the same path, however
// long repeated, and spliced out of like any other.
static void repeats(const Scan &scan) {
  LaneConfig config = Rig::rigConfig(0, true);
  Reference ref{Target::angle({0, 0}), scan.shape, T0};
  if (Lane(config).closest(ref, scan.fastestUs) != Fault::None)
    return;
  const uint64_t period = ref.shape.period(), until = T0 + 6 * period + 500'000;
  std::vector<Emitted> drawn[2];
  uint32_t n = 0;
  for (int k = 0; k < 2; k++) {
    config.lap_segments = k ? Protocol::Limits::LANE_SEGMENTS : 0;
    Lane lane(config);
    lane.reset({0, 0}, T0, 1);
    EXPECT(lane.follow(ref, T0) == Fault::None && lane.extend(until) == Fault::None, scan.name);
    drawn[k].assign(lane.history().begin(), lane.history().end());
    if (!k)
      continue;
    n = lane.lapSegments();
    EXPECT(n, scan.name);
    const Replacement r = lane.take();
    EXPECT(r.back == n && r.fresh < r.segments.size(), scan.name);
    for (size_t i = r.fresh; i < r.segments.size(); i++)
      EXPECT(!std::memcmp(&r.segments[i], &r.segments[i - n], sizeof(Segment)), scan.name);
    // A splice amid the laps drops what is behind it; the scan goes on in its
    // laps, and a stop out of them is drawn.
    uint64_t at;
    EXPECT(lane.splice(until - period - period / 3, 0, at) == Fault::None, scan.name);
    EXPECT(lane.extend(until) == Fault::None && lane.lapSegments() == n, scan.name);
    const auto &h = lane.history();
    bool same = h.size() == drawn[1].size();
    for (size_t i = 0; same && i < h.size(); i++)
      same = h[i].t_us == drawn[1][i].t_us && !std::memcmp(&h[i].segment, &drawn[1][i].segment, sizeof(Segment));
    EXPECT(same, scan.name);
    EXPECT(lane.splice(until - period - period / 3, 0, at) == Fault::None, scan.name);
    lane.hold(at);
    EXPECT(lane.extend(until + 200'000) == Fault::None && !lane.lapSegments(), scan.name);
    const Point16 end = lane.tail().p;
    for (const Emitted &e : lane.history())
      if (e.t_us > until + 100'000)
        EXPECT(std::abs(e.p0.x - end.x) <= 2 && std::abs(e.p0.y - end.y) <= 2, scan.name);
  }
  // The commands sampled alike, wherever their cuts fall.
  double off = 0;
  const auto at = [](const std::vector<Emitted> &d, uint64_t t) {
    auto e = std::upper_bound(d.begin(), d.end(), t, [](uint64_t u, const Emitted &x) { return u < x.t_us; }) - 1;
    const double u = double(t - e->t_us) / e->segment.duration_us, w = 1 - u;
    const Segment &s = e->segment;
    return w * w * w * e->p0.x + 3 * u * w * w * s.p1x + 3 * u * u * w * s.p2x + u * u * u * s.p3x;
  };
  for (uint64_t t = until - 2 * period; t < until; t += 97)
    off = std::max(off, std::fabs(at(drawn[0], t) - at(drawn[1], t)));
  printf("  %-26s repeats %4u segments, within %.1f d of fitting on\n", scan.name, n, off);
  EXPECT(off < 12, scan.name);
}

int main() {
  const Scan scans[] = {
      {"ellipse 20 Hz 1 deg", ellipse(20, 1), {}, 2},
      {"ellipse 50 Hz 0.5 deg", ellipse(50, 0.5), {}, 2},
      {"ellipse 50 Hz 2 deg", ellipse(50, 2), {}, 2},
      {"ellipse 100 Hz 0.5 deg", ellipse(100, 0.5), {}, 2},
      {"sawtooth 1 Hz 0.5 deg", Shape::rasterScan(1, 992'000, 0, 8000, 0.5 * DEG, 0), 1'000'000},
      {"sawtooth 20 Hz 1 deg", Shape::rasterScan(1, 42'000, 0, 8000, 1 * DEG, 0), 50'000},
      {"sawtooth 50 Hz 0.5 deg", Shape::rasterScan(1, 12'000, 0, 8000, 0.5 * DEG, 0), 20'000},
      {"sawtooth 50 Hz 1 deg", Shape::rasterScan(1, 12'000, 0, 8000, 1 * DEG, 0), 20'000},
      {"snake 8 rows (default)", Shape::snake(8, 14'000, 2000, 32'000, 0.5 * DEG, 0.5 * DEG), 160'000},
      {"snake 64 rows", Shape::snake(64, 5120, 2464, 22'571, 1 * DEG, 1 * DEG), 64 * 7584 + 22'571},
      {"snake 256 rows (owner)", Shape::snake(256, 5120, 2464, 22'571, 1.1 * DEG, 0.97 * DEG), 256 * 7584 + 22'571},
  };
  // Dense snakes are the lifted profile's.
  constexpr uint32_t DENSE_US = 200'000;
  for (const Scan &scan : scans)
    for (const bool lifted : {true, false})
      if (lifted || scan.shape.period() < DENSE_US || scan.shape.raster.rows == 1)
        measure(scan, lifted);
  for (const Scan &scan : scans)
    repeats(scan);
  printf("motion-periods: %d failures\n", failures);
  return failures ? 1 : 0;
}
