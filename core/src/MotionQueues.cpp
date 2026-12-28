// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include "MotionPlanner.h"

namespace Motion {

namespace {

// Longer than the reported mirror's warm-up.
constexpr uint64_t WRITTEN_KEEP_US = 1'000'000;

// Largest |value| of the cubic Bézier through control points a, b, c, d.
double cubicPeak(double a, double b, double c, double d) {
  const auto at = [&](double u) {
    const double v = 1 - u;
    return v * v * v * a + 3 * v * v * u * b + 3 * v * u * u * c + u * u * u * d;
  };
  double peak = std::max(std::fabs(a), std::fabs(d));
  // The derivative over 3: p u² + q u + w.
  const double p = -a + 3 * b - 3 * c + d, q = 2 * (a - 2 * b + c), w = b - a;
  const auto consider = [&](double u) {
    if (u > 0 && u < 1)
      peak = std::max(peak, std::fabs(at(u)));
  };
  if (std::fabs(p) < 1e-12) {
    if (std::fabs(q) > 1e-12)
      consider(-w / q);
  } else if (const double disc = q * q - 4 * p * w; disc >= 0) {
    consider((-q + std::sqrt(disc)) / (2 * p));
    consider((-q - std::sqrt(disc)) / (2 * p));
  }
  return peak;
}

} // namespace

bool Stream::Planner::keepFed() {
  if (!started || haltInFlight || hostProbes.stale())
    return false;
  scheduleRepeats(now());
  triggers.sync();
  if (!topUp())
    return false;
  flush();
  return true;
}

bool Stream::Planner::topUp() {
  if (anyHead())
    return false;
  const double n = now();
  bool due = false;
  for (int e = 0; e < 2; e++) {
    LaneCtl &l = lanes[e];
    if (!drawsOn(e, n)) {
      // An active lane left behind the lead starts again from its splice.
      if (!l.resync && active(e) && !l.faulted && l.asked == Replan::None)
        l.ask(Replan::Splice);
      continue;
    }
    due |= depthOf(e).feed(n, l.lane->tail().t_us) == Depth::Feed::TopUp;
  }
  if (due)
    refill(n);
  return due;
}

void Stream::Planner::refill(double n) {
  const uint64_t deepest = std::max(fillUs(0), fillUs(1));
  // A tour's first plan of a visit may take longer than a head horizon
  // holds: its refill is sent a head horizon at a time.
  uint64_t ahead = 2 * HEAD_HORIZON_US;
  for (;;) {
    extend(n, {}, ahead);
    for (int e = 0; e < 2; e++)
      if (!lanes[e].resync)
        enqueue(e, lanes[e].lane->take(), false);
    if (headStamp && std::min(lanes[0].lane->tail().t_us, lanes[1].lane->tail().t_us) >= headEndUs) {
      tourCostUs = std::max(elapsedUs(*headStamp), tourCostUs * 0.9);
      headStamp.reset();
    }
    if (ahead >= deepest)
      return;
    flush();
    ahead = touring ? ahead + HEAD_HORIZON_US : 2 * ahead;
  }
}

bool Stream::Planner::holding(double us) const {
  const double n = now();
  for (int e = 0; e < 2; e++)
    if (drawsOn(e, n) && double(lanes[e].lane->tail().t_us) < n + us)
      return false;
  return true;
}

void Stream::Planner::extend(double n, std::optional<uint64_t> until, uint64_t ahead) {
  const auto within = [&](uint64_t depth) { return uint64_t(n) + std::min<uint64_t>(depth, ahead); };
  // A lane the planner faulted on goes on with the brake its fault pinned
  // until its retry, so its queue never runs dry while moving.
  if (touring && (lanes[0].faulted || lanes[1].faulted)) {
    for (int e = 0; e < 2; e++)
      if (!lanes[e].resync && !resting(e))
        lanes[e].lane->extend(until.value_or(within(fillUs(e))));
    return;
  }
  if (touring) {
    planFailed(-1, tour->extend(until.value_or(within(std::max(fillUs(0), fillUs(1))))));
    for (const Exposure &x : tour->take())
      planExposure(x);
    return;
  }
  for (int e = 0; e < 2; e++) {
    Lane &lane = *lanes[e].lane;
    if (!drawsOn(e, n))
      continue;
    lane.repeatLaps(lapsMost());
    // A repeating lane is granted laps when it runs low, not along with the
    // other lane.
    if (!until && lane.lapSegments() && depthOf(e).feed(n, lane.tail().t_us) == Depth::Feed::Enough)
      continue;
    const Fault f = lane.extend(until.value_or(within(fillUs(e))));
    if (!lanes[e].faulted)
      planFailed(e, f);
  }
}

void Stream::Planner::unwrite(int e, uint64_t from) {
  LaneCtl &l = lanes[e];
  auto &w = l.written;
  while (w.size() > 1 && w.back().tUs >= from)
    w.pop_back();
  for (const SentSegment &g : s.journal_->since(e, from))
    w.push_back(g);
  l.response.rewind(from);
}

void Stream::Planner::write(LaneCtl &l, const Replacement &r) {
  auto &w = l.written;
  if (w.empty() && !r.segments.empty())
    w.push_back({0, r.t_start_us, r.p0, Segment{1, r.p0.x, r.p0.y, r.p0.x, r.p0.y, r.p0.x, r.p0.y}});
  while (w.size() > 1 && w.back().tUs >= r.t_start_us)
    w.pop_back();
  uint64_t t = r.t_start_us;
  Point16 p0 = r.p0;
  for (const Segment &g : r.segments) {
    w.push_back({0, t, p0, g});
    t += g.duration_us;
    p0 = g.p3();
  }
  while (w.size() > 1 && w.front().tUs + WRITTEN_KEEP_US + s.options_.repeatedDepthUs < w.back().tUs)
    w.pop_front();
}

void Stream::Planner::enqueue(int e, Replacement r, bool head) {
  LaneCtl &l = lanes[e];
  std::vector<MirrorSample> mirror;
  if (l.prefix) {
    Prefix prefix = std::move(*l.prefix);
    l.prefix.reset();
    prefix.segments.insert(prefix.segments.end(), r.segments.begin(), r.segments.end());
    r = {prefix.firstSeq, prefix.tStart, prefix.p0, std::move(prefix.segments)};
    mirror = std::move(prefix.mirror);
    head = true;
  }
  if (r.segments.empty()) {
    if (head)
      l.snapshot.reset();
    return;
  }
  const uint64_t lead = mirrorLead(e);
  uint64_t end = r.t_start_us;
  for (const Segment &g : r.segments)
    end += g.duration_us;
  const uint64_t from =
      mirror.empty() ? r.t_start_us + lead : mirror.back().tUs + MIRROR_STEP_US;
  write(l, r);
  for (const MirrorSample &m : reportedMirror(e, from, end + lead, r.t_start_us,
                                              [&](double t) { return writtenAt(e, t); }))
    mirror.push_back(m);
  Point16 q = r.p0;
  for (const Segment &g : r.segments) {
    l.commandPeak.x = std::max(l.commandPeak.x, cubicPeak(q.x, g.p1x, g.p2x, g.p3x));
    l.commandPeak.y = std::max(l.commandPeak.y, cubicPeak(q.y, g.p1y, g.p2y, g.p3y));
    q = g.p3();
  }
  l.queue.add(r, head, lead, mirror);
}

void Stream::Planner::flush() {
  for (int e = 0; e < 2; e++) {
    LaneCtl &l = lanes[e];
    while (!l.resync && !l.repair.lost() && l.queue.ready()) {
      SegmentPacket out = l.queue.take();
      const size_t segments = out.segments.size();
      delivery.segments(e, std::move(out));
      std::scoped_lock lk(s.metricsMtx_);
      s.metrics_.segmentPackets++;
      s.metrics_.segments += segments;
    }
  }
}

} // namespace Motion
