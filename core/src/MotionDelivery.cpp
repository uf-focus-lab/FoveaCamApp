// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include "MotionPlanner.h"

#include <cstdio>
#include <cstring>

#include <Protocol/Names.h>

#include "utils/debug.h"

namespace Motion {

namespace {

constexpr int64_t STATE_PERIOD_NS = 50'000'000;
constexpr int64_t STATE_RETRY_NS = 2'000'000;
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

const char *programName(Program::Kind kind) {
  switch (kind) {
  case Program::Kind::Follow: return "follow";
  case Program::Kind::Scan: return "scan";
  default: return "idle";
  }
}

} // namespace

void Stream::Planner::dropVisits() {
  pendingVisits.reset();
  nextVisits = nullptr;
}

void Stream::Planner::send(uint32_t firstId, const std::vector<Trigger> &chunk, bool resent) {
  Packet::TriggersHeader head{};
  head.count = uint8_t(chunk.size());
  head.first_id = firstId;
  const int64_t sent = hostNow();
  auto inbox = s.inbox_;
  auto payload = std::make_shared<std::vector<Packet::Trigger>>();
  for (const Trigger &t : chunk)
    payload->push_back({t.openUs, t.pulseUs, t.cameras});
  auto entries = std::make_shared<std::vector<Trigger>>(chunk);
  s.link_->triggers(head, payload->data(),
                    [inbox, payload, entries, firstId, sent, resent, &host = s.host_](
                        Controller::Result<Packet::TriggersAck> &&r) {
                      const int64_t received = host.nowNs();
                      inbox->post([r = std::move(r), entries, firstId, sent, resent, received](Planner &p) {
                        if (r.ok())
                          p.s.clock_.add(sent, received, r.ack.now);
                        p.triggers.replied(firstId, *entries, r.response, r.ack.tail_id, resent);
                      });
                    });
  count(&Metrics::triggerPackets);
}

void Stream::Planner::report(FaultRecord rec) {
  rec.atNs = hostNow();
  rec.atUs = s.clock_.valid() ? uint64_t(std::max(0.0, now())) : 0;
  publish(rec);
}

void Stream::Planner::endWithBrake(int e, uint64_t t0, Point16 rest, bool hold) {
  Journal::BrakeRule rule;
  rule.rangeD = lanes[e].lane->config().limits.range_d;
  rule.hold = hold;
  if (profile == Profile::Lifted)
    for (int k = 0; k < 2; k++) {
      const Mirror::Plant &plant = calibration.plants[size_t(Profile::Lifted)][e][k];
      rule.halfUs[k] = Mirror::shapedBrake(plant.resonance_hz, plant.q).half_us;
    }
  std::optional<Journal::Braked> braked = s.journal_->braked(e, t0, rest, rule);
  if (!braked)
    return;
  auto &w = lanes[e].written;
  while (!w.empty() && w.back().tUs >= braked->keptUs)
    w.pop_back();
  for (const SentSegment &g : braked->path)
    if (g.tUs >= braked->keptUs)
      w.push_back(g);
  const Vec2 lag = lagOf(e);
  const bool judged = forwarded(e);
  const uint64_t changes = judged ? t0 : t0 + uint64_t(std::max(0.0, std::min(lag.x, lag.y)));
  double tail = std::max(0.0, std::max(lag.x, lag.y)) * (judged ? 4 : 1);
  if (lanes[e].lane->modelled())
    for (const Mirror::Plant &a : config(e).plant)
      tail = std::max(tail, Mirror::settleUs(a));
  const uint64_t settled = braked->restUs + uint64_t(tail);
  const std::vector<MirrorSample> mirror =
      judged ? reportedMirror(e, changes, settled + MIRROR_STEP_US, t0,
                              [&](double t) { return commandAt(braked->path, t); })
             : sampleMirror(changes, settled + MIRROR_STEP_US, [&](double t) {
                 return Vec2{commandAt(braked->path, t - lag.x).x, commandAt(braked->path, t - lag.y).y};
               });
  s.journal_->brake(e, std::move(braked->path), changes, mirror);
}

void Stream::Planner::sendHalt() {
  haltInFlight = true;
  const int64_t sent = hostNow();
  auto inbox = s.inbox_;
  s.link_->halt([inbox, sent, &host = s.host_](Controller::Result<Packet::HaltAck> &&r) {
    const int64_t received = host.nowNs();
    inbox->post([r = std::move(r), sent, received](Planner &p) {
      p.onHalt(r, sent, received);
    });
  });
}

void Stream::Planner::onHalt(const Controller::Result<Packet::HaltAck> &r, int64_t sent, int64_t received) {
  if (!r.ok() && r.response.failure == Failure::Lost)
    return sendHalt();
  haltInFlight = false;
  if (!r.ok()) {
    fault("halt", -1, refusal(r.response));
    if (!started)
      started = true;
    return;
  }
  s.clock_.add(sent, received, r.ack.now);
  started = true;
  triggers.halted(r.ack.tail_id);
  for (int e = 0; e < 2; e++) {
    LaneCtl &l = lanes[e];
    l.queue.halted(r.ack.tail_seq[e]);
    l.snapshot.reset();
    l.prefix.reset();
    l.rest = Point16{r.ack.x[e], r.ack.y[e]};
    l.brake.reset();
    endWithBrake(e, r.ack.now, *l.rest, false);
    l.resync = true;
    l.halted = true;
    l.resyncSinceNs = received;
  }
  stateWanted = true;
}

void Stream::Planner::markResync(int e, const std::string &why) {
  LaneCtl &l = lanes[e];
  if (!l.resync) {
    VERBOSE("Motion lane %d resync: %s", e, why.c_str());
    l.resyncWhy = why;
    if (s.clock_.valid()) {
      const uint64_t n = uint64_t(std::max(0.0, now()));
      joiner.offPlan(e, n);
      triggers.withdrawVisits(camerasOf(uint8_t(1 << e)), n);
    }
  }
  l.resync = true;
  l.halted = false;
  l.resyncSinceNs = hostNow();
  l.queue.clear();
  l.repair.forget();
  l.snapshot.reset();
  l.prefix.reset();
  l.rest.reset();
  stateWanted = true;
}

void Stream::Planner::onState(const Packet::State &st, int64_t asked, int64_t received, bool pushed) {
  state = st;
  lastStateNs = received;
  enabled = st.enabled != 0;
  if (enabled && st.profile <= uint8_t(Profile::Lifted) && asked >= grantedNs)
    setProfile(Profile(st.profile));
  for (int e = 0; e < 2; e++) {
    LaneCtl &l = lanes[e];
    l.braking = st.lanes[e].flags & Packet::LANE_BRAKING;
    const Packet::LaneStatus &status = st.lanes[e];
    const bool settled = !l.queue.inFlight();
    l.queue.reported(status.playing_seq, settled ? status.tail_seq : l.queue.tail(), status.free);
    if (settled)
      l.rest = Point16{status.x, status.y};
    if (l.brake && l.rest && !l.braking && asked > l.brake->reportedNs) {
      endWithBrake(e, l.brake->t0, *l.rest, l.brake->hold);
      l.brake.reset();
    }
    if (!enabled && !l.resync)
      markResync(e, "controller disabled");
    else if (!pushed && l.repair.lost() && settled && asked > l.repair.lostSinceNs())
      reconcile(e, st.lanes[e]);
  }
  {
    std::scoped_lock lk(s.metricsMtx_);
    Metrics &m = s.metrics_;
    m.enabled = enabled;
    m.maxLoopGapUs = std::max(m.maxLoopGapUs, st.max_loop_gap_us);
    m.tickJitterUs = std::max(m.tickJitterUs, st.tick_jitter_us);
    m.maxLateWriteUs = std::max(m.maxLateWriteUs, st.max_late_write_us);
    for (int e = 0; e < 2; e++)
      m.envelopePeak[e] = std::max(m.envelopePeak[e], st.envelope_peak[e]);
  }
  if (pushed)
    fault("disarm", -1, "controller disarmed itself", st.disarm);
}

void Stream::Planner::reconcile(int e, const Packet::LaneStatus &st) {
  LaneCtl &l = lanes[e];
  reserve.replied(l.repair.lostSentNs(), hostNow());
  LaneRepair::Found found = l.repair.reconcile(
      st.tail_seq, {st.x, st.y},
      [&](bool headHeld) { return now() + (headHeld ? s.options_.leadUs : spliceLeadUs); }, bool(l.snapshot));
  for (const SegmentPacket &packet : found.held)
    s.journal_->record(e, packet);
  if (!found.held.empty() && found.held.front().head) {
    l.snapshot.reset();
    spliceLeadUs = s.options_.leadUs;
  }
  if (!found.again.empty())
    l.queue.again(std::move(found.again));
  if (found.takeBackFrom)
    takeBack(e, *found.takeBackFrom);
  if (found.restart)
    markResync(e, "lost segments");
}

void Stream::Planner::takeBack(int e, uint64_t fromUs) {
  LaneCtl &l = lanes[e];
  unwrite(e, fromUs);
  restore(e);
  dropPlanned(e);
  l.snapshot.reset();
  l.queue.clear();
  rebuildTour();
  for (int k = 0; k < 2; k++)
    if (k == e || touring)
      lanes[k].replan = lanes[k].reapply = true;
  retrackOnly = false;
}

void Stream::Planner::pollState(int64_t host) {
  if (stateInFlight || hostStale)
    return;
  const bool due = host - lastStateSentNs >= STATE_PERIOD_NS ||
                   (stateWanted && host - lastStateSentNs >= STATE_RETRY_NS);
  if (!due)
    return;
  stateInFlight = true;
  stateWanted = false;
  lastStateSentNs = host;
  auto inbox = s.inbox_;
  s.link_->request(Protocol::GET, Protocol::STATE, nullptr, 0,
                   [inbox, host, &clock = s.host_](Controller::Response &&r) {
                     const int64_t received = clock.nowNs();
                     inbox->post([r = std::move(r), host, received](Planner &p) {
                       p.stateInFlight = false;
                       p.count(&Metrics::statePackets);
                       if (!r.ok() || r.payload.size() != sizeof(Packet::State))
                         return;
                       Packet::State st;
                       std::memcpy(&st, r.payload.data(), sizeof st);
                       p.s.clock_.add(host, received, st.now);
                       p.onState(st, host, received, false);
                     });
                   },
                   Controller::Patience::Motion);
}

void Stream::Planner::onFault(const Packet::Fault &f, int64_t received) {
  FaultRecord rec;
  rec.source = FaultRecord::Source::Controller;
  rec.kind = Protocol::Names::fault(f.kind);
  rec.lane = f.lane < Packet::LANES ? f.lane : -1;
  rec.count = f.count;
  rec.atUs = f.at;
  rec.atNs = s.clock_.toHost(double(f.at));
  rec.seq = f.seq;
  rec.value = f.value;
  using K = Packet::FaultKind;
  if (K(f.kind) == K::Clamp && rec.lane >= 0) {
    clampTicks[rec.lane] += f.count;
    clampWorstD[rec.lane] = std::max(clampWorstD[rec.lane], f.value);
    metricsAdd(&Metrics::clamps, f.count);
    char detail[96];
    std::snprintf(detail, sizeof detail, "%c eye · %llu ticks clamped · worst %.3f V past the envelope",
                  "LR"[rec.lane], (unsigned long long)clampTicks[rec.lane],
                  clampWorstD[rec.lane] / double(L::D_PER_VOLT));
    rec.detail = detail;
  }
  publish(rec);
  switch (K(f.kind)) {
  case K::Underrun:
    count(&Metrics::underruns);
    if (rec.lane >= 0) {
      // Planned past the fault: the controller lacked what was sent;
      // short of it: the planner fell behind.
      const LaneCtl &l = lanes[rec.lane];
      WARN("Motion underrun on lane %c: planned %.1f ms past it, %zu packets with a lost "
           "reply, %u in flight, service gap %.1f ms, reply wait %.1f ms, reserve %.1f ms",
           "LR"[rec.lane], (double(l.lane->tail().t_us) - double(f.at)) / 1e3, l.repair.lost(),
           l.queue.inFlight(), reserve.stallUs() / 1e3, reserve.replyUs(received) / 1e3, reserveUs() / 1e3);
      markResync(rec.lane, "underrun");
      lanes[rec.lane].brake = LaneCtl::Brake{f.at, false, received};
    }
    starvedTour(received);
    break;
  case K::LateSplice:
    if (rec.lane >= 0)
      markResync(rec.lane, "late splice");
    break;
  case K::LateTick:
    for (int e = 0; e < 2; e++)
      markResync(e, rec.kind);
    break;
  default:
    break;
  }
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
    const Fault f = lane.extend(until.value_or(within(fillUs(e))));
    if (!lanes[e].faulted)
      planFailed(e, f);
  }
}

bool Stream::Planner::keepFed() {
  if (!started || haltInFlight || hostStale)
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
      if (!l.resync && active(e) && !l.faulted)
        l.replan = true;
      continue;
    }
    if (double(l.lane->tail().t_us) < n + double(lowWaterUs(e)))
      due = true;
  }
  if (due)
    refill(n);
  return due;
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
  while (w.size() > 1 && w.front().tUs + WRITTEN_KEEP_US < w.back().tUs)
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
    while (!l.resync && !l.repair.lost() && l.queue.ready())
      send(e, l.queue.take());
  }
}

void Stream::Planner::send(int e, SegmentPacket out) {
  Packet::SegmentsHeader head{};
  head.lane = uint8_t(e);
  head.count = uint8_t(out.segments.size());
  head.first_seq = out.firstSeq;
  head.t_start = out.tStart;
  static_assert(sizeof(Packet::Segment) == sizeof(Segment));
  const int64_t sent = hostNow();
  auto inbox = s.inbox_;
  auto packet = std::make_shared<SegmentPacket>(std::move(out));
  s.link_->segments(
      head, reinterpret_cast<const Packet::Segment *>(packet->segments.data()),
      [inbox, e, packet, sent, &host = s.host_](Controller::Result<Packet::SegmentsAck> &&r) {
        const int64_t received = host.nowNs();
        inbox->post([r = std::move(r), e, packet, sent, received](Planner &p) {
          p.onSegments(e, *packet, r, sent, received);
        });
      });
  std::scoped_lock lk(s.metricsMtx_);
  s.metrics_.segmentPackets++;
  s.metrics_.segments += head.count;
}

void Stream::Planner::sampleDepth(double n) {
  std::scoped_lock lk(s.metricsMtx_);
  for (int e = 0; e < 2; e++) {
    LaneCtl &l = lanes[e];
    LaneMetrics &m = s.metrics_.lanes[e];
    const double end = s.journal_->endUs(e);
    m.depthUs = std::max(0.0, end - n);
    const bool streaming = enabled && active(e) && !l.resync && !l.faulted && end > n;
    if (streaming)
      m.minDepthUs = m.minDepthUs < 0 ? m.depthUs : std::min(m.minDepthUs, m.depthUs);
    m.state = !active(e)   ? "idle"
              : !enabled   ? "disabled"
              : l.faulted  ? "faulted"
              : l.resync   ? "restarting"
              : streaming  ? "streaming"
                           : "idle";
    m.playingSeq = l.queue.playing();
    m.tailSeq = l.queue.tail();
    m.free = l.queue.room();
    m.inFlight = l.queue.inFlight();
    m.lagUs = lagOf(e);
    m.program = touring ? "tour" : programName(l.applied.kind);
    m.revision = l.revision;
    m.commandPeakVolts = l.commandPeak / double(Protocol::Limits::D_PER_VOLT);
    m.timing = touring ? std::nullopt : l.timing;
    const Limits &limits = calibration.limits[size_t(profile)][e];
    m.rangeVolts = limits.range_d / double(Protocol::Limits::D_PER_VOLT);
    m.slewVoltsPerMs = limits.slew_d_per_ms / double(Protocol::Limits::D_PER_VOLT);
  }
  if (s.planningProbed_.exchange(false))
    planning.maxUs = planning.prepareMaxUs = planning.trialMaxUs = 0;
  planning.reserveUs = reserveUs();
  planning.replyUs = reserve.replyUs(hostNow());
  s.metrics_.planning = planning;
  s.metrics_.streaming =
      s.metrics_.lanes[0].state == "streaming" ||
      s.metrics_.lanes[1].state == "streaming";
  s.metrics_.triggersQueued = uint32_t(triggers.queueSize());
  s.metrics_.repeats = uint32_t(triggers.repeatCount());
}

void Stream::Planner::planExposure(const Exposure &x) {
  if (x.visit_id >= visitTable.size())
    return;
  const VisitRequest &v = visitTable[x.visit_id];
  if (x.window.close_us <= x.window.open_us)
    return;
  Trigger t;
  t.openUs = x.window.open_us;
  t.pulseUs = uint32_t(x.window.close_us - x.window.open_us);
  t.cameras = x.cameras;
  t.skipped = x.skipped;
  t.origin = ExposureRecord::Origin::Visit;
  t.visitId = v.id;
  t.visitIndex = x.visit_id;
  t.jumpUs = x.jump_us;
  t.jumpBound = x.bound;
  t.strayRad = x.stray_rad;
  t.visitGen = visitGen;
  t.slot = x.visit_id;
  t.program = uint32_t(visitGen);
  stamp(t);
  for (int e = 0; e < 2; e++)
    if (x.eyes & (1 << e)) {
      const VisitRequest::Drawn d = drawnOf(v, e);
      const Reference ref{targetOf(v.aim), d.shape, x.phase_anchor_us};
      if (v.shape.kind == Shape::Kind::Raster)
        t.sweepToleranceD[e] = d.timing.residual.tolerance_d;
      t.reach[e] = d.timing.reach;
      t.hasRef[e] = true;
      t.ref[e] = ref;
      t.update[e] = updateOf(v.aim);
    }
  triggers.visit(std::move(t), x.pulse_us);
}

void Stream::Planner::onExposure(const Packet::Exposure &x) {
  if (const std::optional<Trigger> t = triggers.fired(x.id))
    publish(*t, x, ExposureJoiner::Source::Controller);
}

void Stream::Planner::publish(const Trigger &t, const Packet::Exposure &x, ExposureJoiner::Source source) {
  const ExposureRecord rec = joiner.join(t, x, source, {lanes[0].lane.get(), lanes[1].lane.get()});
  count(t.skipped ? &Metrics::skipped : &Metrics::exposures);
  if (rec.offPath)
    count(&Metrics::offPath);
  if (rec.strobe != ExposureRecord::Strobe::Ok)
    count(&Metrics::strobeLate);
  if (rec.unpaced)
    count(&Metrics::unpaced);
  if (rec.unrecorded)
    count(&Metrics::unrecorded);
  s.exposures_->emit(rec);
  if (source == ExposureJoiner::Source::Controller && x.t_trigger)
    publishEvents(rec);
}

void Stream::Planner::publishEvents(const ExposureRecord &rec) {
  for (int c = 0; c < 3; c++) {
    const uint8_t camera = uint8_t(1 << c);
    if (!(rec.cameras & camera))
      continue;
    auto e = std::make_shared<ExposureEvent>();
    e->camera = camera;
    const int eye = camera == CAMERA_L ? 0 : camera == CAMERA_R ? 1 : -1;
    const bool strobed = eye >= 0 && rec.eyes[eye].riseNs && rec.eyes[eye].fallNs;
    e->openNs = strobed ? rec.eyes[eye].riseNs : rec.triggerNs;
    e->closeNs = strobed ? rec.eyes[eye].fallNs
                 : rec.releaseNs ? rec.releaseNs
                                 : rec.triggerNs + int64_t(rec.pulseUs) * 1000;
    e->plannedOpenUs = rec.plannedOpenUs;
    e->pulseUs = rec.pulseUs;
    e->requestId = rec.requestId;
    e->occurrence = rec.occurrence;
    e->slot = rec.slot;
    e->program = rec.program;
    if (eye >= 0)
      s.recordWindow(eye, {e->openNs, e->closeNs});
    s.exposureOut_[c]->push(std::move(e));
  }
}

void Stream::Planner::fault(const std::string &kind, int lane, const std::string &detail,
           int32_t value, uint32_t seq, int32_t index,
           std::optional<uint64_t> kept) {
  FaultRecord rec;
  rec.index = index;
  rec.kept = kept;
  rec.kind = kind;
  rec.lane = lane;
  rec.detail = detail;
  rec.value = value;
  rec.seq = seq;
  report(std::move(rec));
}

void Stream::Planner::publish(const FaultRecord &rec) {
  count(&Metrics::faults);
  s.faults_->emit(rec);
}

void Stream::Planner::metricsAdd(uint64_t Metrics::*field, uint64_t n) {
  std::scoped_lock lk(s.metricsMtx_);
  s.metrics_.*field += n;
}

void Stream::Planner::hostGate(int64_t host) {
  std::function<void()> probe;
  {
    std::scoped_lock lk(s.probeMtx_);
    probe = s.probe_;
  }
  if (!probe)
    return;
  if (host - lastProbeNs >= HOST_PROBE_NS) {
    lastProbeNs = host;
    if (s.hostAliveNs_.load() >= unansweredNs)
      unansweredNs = host;
    probe();
  }
  const bool stale = s.hostAliveNs_.load() < unansweredNs && host - unansweredNs > HOST_STALE_NS;
  if (stale && !hostStale) {
    hostStale = true;
    s.claim(LEFT | RIGHT);
    fault("hostStale", -1, "host unresponsive; motion halted");
    halt();
  } else if (!stale && hostStale) {
    hostStale = false;
  }
  std::scoped_lock lk(s.metricsMtx_);
  s.metrics_.hostAlive = !hostStale;
}

} // namespace Motion
