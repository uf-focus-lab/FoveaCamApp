// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include "MotionJournal.h"

#include <algorithm>
#include <cmath>

#include <Protocol/Limits.h>

namespace Motion {

namespace L = Protocol::Limits;

namespace {

// Per axis, a brake from position p at velocity v (d, d/µs) ending at rest
// after T µs: constant deceleration in the baseline profile; in the lifted
// profile a single step to the velocity that lands it in T, the damped
// half period. T = 0 jumps to rest.
struct BrakeAxis {
  double p, v, rest, T;
  bool decelerating;

  double at(double tau) const {
    if (tau >= T)
      return rest;
    return decelerating ? p + v * tau - v * tau * tau / (2 * T) : p + (rest - p) * tau / T;
  }
  double rate(double tau) const {
    if (tau >= T)
      return 0;
    return decelerating ? v * (1 - tau / T) : (rest - p) / T;
  }
};

// Exact for the quadratic and linear pieces of a BrakeAxis.
Segment hermite(const BrakeAxis (&a)[2], double from, double to) {
  const double D = to - from;
  Segment g{uint16_t(std::lround(D)), 0, 0, 0, 0, 0, 0};
  const auto axis = [&](const BrakeAxis &b, int16_t &p1, int16_t &p2, int16_t &p3) {
    p1 = roundD(b.at(from) + b.rate(from) * D / 3);
    p2 = roundD(b.at(to) - b.rate(to) * D / 3);
    p3 = roundD(b.at(to));
  };
  axis(a[0], g.p1x, g.p2x, g.p3x);
  axis(a[1], g.p1y, g.p2y, g.p3y);
  return g;
}

// The first `dt` µs of `g` from p0.
Segment head(Point16 p0, const Segment &g, uint16_t dt) {
  const double u = double(dt) / g.duration_us;
  const auto split = [u](double a, double b, double c, double d, int16_t &q1, int16_t &q2,
                         int16_t &q3) {
    const double ab = a + (b - a) * u, bc = b + (c - b) * u, cd = c + (d - c) * u;
    const double abc = ab + (bc - ab) * u, bcd = bc + (cd - bc) * u;
    q1 = roundD(ab);
    q2 = roundD(abc);
    q3 = roundD(abc + (bcd - abc) * u);
  };
  Segment out{dt, 0, 0, 0, 0, 0, 0};
  split(p0.x, g.p1x, g.p2x, g.p3x, out.p1x, out.p2x, out.p3x);
  split(p0.y, g.p1y, g.p2y, g.p3y, out.p1y, out.p2y, out.p3y);
  return out;
}

void interpolate(const std::deque<MirrorSample> &samples, double t, EyePose &pose) {
  if (samples.empty() || t < double(samples.front().tUs))
    return;
  pose.mirrorValid = true;
  if (t >= double(samples.back().tUs)) {
    pose.mirror = samples.back().d;
    return;
  }
  const auto next = std::upper_bound(
      samples.begin(), samples.end(), t,
      [](double v, const MirrorSample &m) { return v < double(m.tUs); });
  const size_t i = size_t(next - samples.begin()) - 1, n = samples.size();
  const auto adjacent = [&](size_t a) {
    return samples[a + 1].tUs - samples[a].tUs == MIRROR_STEP_US;
  };
  if (!adjacent(i)) {
    pose.mirror = samples[i].d;
    return;
  }
  const Vec2 p1 = samples[i].d, p2 = samples[i + 1].d;
  const Vec2 p0 = i > 0 && adjacent(i - 1) ? samples[i - 1].d : p1;
  const Vec2 p3 = i + 2 < n && adjacent(i + 1) ? samples[i + 2].d : p2;
  const double h = MIRROR_STEP_US, u = (t - double(samples[i].tUs)) / h;
  const Vec2 m1 = (p2 - p0) * 0.5, m2 = (p3 - p1) * 0.5;
  const double u2 = u * u, u3 = u2 * u;
  pose.mirror = p1 * (2 * u3 - 3 * u2 + 1) + m1 * (u3 - 2 * u2 + u) + p2 * (-2 * u3 + 3 * u2) +
                m2 * (u3 - u2);
  pose.mirrorRate = (p1 * (6 * u2 - 6 * u) + m1 * (3 * u2 - 4 * u + 1) + p2 * (-6 * u2 + 6 * u) +
                     m2 * (3 * u2 - 2 * u)) /
                    h;
}

} // namespace

int16_t roundD(double d) {
  return int16_t(std::lround(std::clamp(d, -double(L::D_MAX), double(L::D_MAX))));
}

Vec2 commandAt(const std::deque<SentSegment> &ring, double t) {
  const auto next = std::upper_bound(ring.begin(), ring.end(), t, [](double v, const SentSegment &g) {
    return v < double(g.tUs);
  });
  if (next == ring.begin())
    return {double(ring.front().p0.x), double(ring.front().p0.y)};
  const SentSegment &g = *std::prev(next);
  const Sample q =
      evaluate(g.p0, g.segment, float(std::min(t - double(g.tUs), double(g.segment.duration_us))));
  return {q.x, q.y};
}

uint64_t SegmentPacket::endUs() const {
  uint64_t t = tStart;
  for (const Segment &g : segments)
    t += g.duration_us;
  return t;
}

void Journal::record(int e, const SegmentPacket &out, bool within) {
  std::scoped_lock lk(mtx_);
  auto &ring = segments_[e];
  std::vector<SentSegment> sent;
  uint64_t t = out.tStart;
  Point16 p0 = out.p0;
  uint32_t seq = out.firstSeq;
  for (const Segment &g : out.segments) {
    sent.push_back({seq++, t, p0, g});
    t += g.duration_us;
    p0 = g.p3();
  }
  const uint64_t end = within ? t : UINT64_MAX;
  const auto from = std::lower_bound(ring.begin(), ring.end(), out.tStart,
                                     [](const SentSegment &g, uint64_t at) { return g.tUs < at; });
  const auto to = std::lower_bound(from, ring.end(), end,
                                   [](const SentSegment &g, uint64_t at) { return g.tUs < at; });
  ring.insert(ring.erase(from, to), sent.begin(), sent.end());
  while (!ring.empty() && ring.front().tUs + JOURNAL_KEEP_US < ring.back().tUs)
    ring.pop_front();
  auto &mirror = mirror_[e];
  const uint64_t mirrorEnd = !within             ? UINT64_MAX
                             : out.mirror.empty() ? out.mirrorFrom
                                                  : out.mirror.back().tUs + 1;
  const auto mFrom = std::lower_bound(mirror.begin(), mirror.end(), out.mirrorFrom,
                                      [](const MirrorSample &m, uint64_t at) { return m.tUs < at; });
  const auto mTo = std::lower_bound(mFrom, mirror.end(), mirrorEnd,
                                    [](const MirrorSample &m, uint64_t at) { return m.tUs < at; });
  mirror.insert(mirror.erase(mFrom, mTo), out.mirror.begin(), out.mirror.end());
  while (!mirror.empty() && mirror.front().tUs + JOURNAL_KEEP_US < mirror.back().tUs)
    mirror.pop_front();
}

std::vector<SentSegment> Journal::since(int lane, uint64_t fromUs) const {
  std::scoped_lock lk(mtx_);
  std::vector<SentSegment> out;
  for (const SentSegment &g : segments_[lane])
    if (g.tUs >= fromUs)
      out.push_back(g);
  return out;
}

double Journal::endUs(int lane) const {
  std::scoped_lock lk(mtx_);
  const auto &path = segments_[lane];
  return path.empty() ? 0 : double(path.back().tUs + path.back().segment.duration_us);
}

void Journal::window(int lane, uint64_t fromUs, uint64_t openUs, uint64_t closeUs,
                     EyeExposure &out) const {
  std::scoped_lock lk(mtx_);
  for (const SentSegment &g : segments_[lane])
    if (g.tUs + g.segment.duration_us > fromUs && g.tUs <= closeUs)
      out.segments.push_back(g);
  for (const MirrorSample &m : mirror_[lane])
    if (m.tUs + MIRROR_STEP_US > openUs && m.tUs < closeUs + MIRROR_STEP_US)
      out.mirror.push_back(m);
}

void Journal::poses(double t, EyePose (&eyes)[2]) const {
  std::scoped_lock lk(mtx_);
  for (int e = 0; e < 2; e++) {
    const auto &ring = segments_[e];
    if (ring.empty() || t < double(ring.front().tUs))
      continue;
    const SentSegment &last = ring.back();
    EyePose &pose = eyes[e];
    pose.valid = true;
    if (t >= double(last.tUs) + last.segment.duration_us) {
      pose.held = true;
      pose.d = {double(last.segment.p3x), double(last.segment.p3y)};
      continue;
    }
    auto it = std::upper_bound(ring.begin(), ring.end(), t,
                               [](double v, const SentSegment &g) { return v < double(g.tUs); });
    const SentSegment &g = *std::prev(it);
    const Sample q = evaluate(g.p0, g.segment, float(t - double(g.tUs)));
    pose.d = {q.x, q.y};
    pose.rate = {q.vx, q.vy};
  }
  for (int e = 0; e < 2; e++)
    interpolate(mirror_[e], t, eyes[e]);
}

std::optional<Journal::Braked> Journal::braked(int e, uint64_t t0, Point16 rest,
                                               const BrakeRule &rule) const {
  Braked out;
  {
    std::scoped_lock lk(mtx_);
    if (segments_[e].empty() || t0 < segments_[e].front().tUs)
      return std::nullopt;
    out.path = segments_[e];
  }
  auto &ring = out.path;
  while (ring.size() > 1 && ring.back().tUs >= t0)
    ring.pop_back();
  SentSegment &last = ring.back();
  // Ring segments from here on change below.
  const uint64_t kept = last.tUs;
  const uint64_t end = last.tUs + last.segment.duration_us;
  const uint32_t seq = last.seq;
  Vec2 p, v;
  Point16 p0;
  if (t0 < end) {
    const Sample q = evaluate(last.p0, last.segment, float(t0 - last.tUs));
    p = {q.x, q.y};
    v = {q.vx, q.vy};
    if (t0 > last.tUs) {
      last.segment = head(last.p0, last.segment, uint16_t(t0 - last.tUs));
      p0 = last.segment.p3();
    } else {
      p0 = last.p0;
      ring.pop_back();
    }
  } else {
    const Segment &g = last.segment;
    p0 = g.p3();
    p = {double(p0.x), double(p0.y)};
    if (t0 - end <= L::TICK_US)
      v = {3.0 * (g.p3x - g.p2x) / g.duration_us, 3.0 * (g.p3y - g.p2y) / g.duration_us};
  }
  if (rule.hold)
    v = {0, 0};
  const double pk[2] = {p.x, p.y}, vk[2] = {v.x, v.y}, rk[2] = {double(rest.x), double(rest.y)};
  BrakeAxis axes[2];
  for (int k = 0; k < 2; k++) {
    double T = 0;
    if (rule.halfUs[k]) {
      if (vk[k] != 0)
        T = *rule.halfUs[k];
    } else if (vk[k] * (rk[k] - pk[k]) > 0) {
      T = 2 * (rk[k] - pk[k]) / vk[k];
    }
    axes[k] = {pk[k], vk[k], rk[k], std::round(T), !rule.halfUs[k]};
  }
  std::vector<double> bounds;
  for (const BrakeAxis &a : axes)
    for (double b = 0; b < a.T;) {
      b = std::min(a.T, b + UINT16_MAX);
      bounds.push_back(b);
    }
  std::sort(bounds.begin(), bounds.end());
  bounds.erase(std::unique(bounds.begin(), bounds.end()), bounds.end());
  if (bounds.empty())
    bounds.push_back(1);
  // The controller clamps its brake to the range it rests within.
  const auto bound = [&](double start, double end) {
    return std::max({rule.rangeD, std::fabs(start), std::fabs(end)});
  };
  const double bx = bound(p.x, rest.x), by = bound(p.y, rest.y);
  double from = 0;
  for (double to : bounds) {
    Segment g = hermite(axes, from, to);
    g.p1x = int16_t(std::clamp<double>(g.p1x, -bx, bx));
    g.p2x = int16_t(std::clamp<double>(g.p2x, -bx, bx));
    g.p3x = int16_t(std::clamp<double>(g.p3x, -bx, bx));
    g.p1y = int16_t(std::clamp<double>(g.p1y, -by, by));
    g.p2y = int16_t(std::clamp<double>(g.p2y, -by, by));
    g.p3y = int16_t(std::clamp<double>(g.p3y, -by, by));
    if (to == bounds.back()) {
      g.p3x = rest.x;
      g.p3y = rest.y;
    }
    ring.push_back({seq, t0 + uint64_t(from), p0, g});
    p0 = g.p3();
    from = to;
  }
  out.keptUs = kept;
  out.restUs = t0 + uint64_t(from);
  return out;
}

void Journal::brake(int lane, std::deque<SentSegment> path, uint64_t mirrorFromUs,
                    const std::vector<MirrorSample> &mirror) {
  std::scoped_lock lk(mtx_);
  segments_[lane] = std::move(path);
  auto &samples = mirror_[lane];
  while (!samples.empty() && samples.back().tUs >= mirrorFromUs)
    samples.pop_back();
  samples.insert(samples.end(), mirror.begin(), mirror.end());
}

} // namespace Motion
