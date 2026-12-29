// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include "MotionPlanner.h"

#include <cstdio>

#include <Protocol/Names.h>

#include "utils/debug.h"

namespace Motion {

namespace {

constexpr int64_t STATE_PERIOD_NS = 50'000'000;
constexpr int64_t STATE_RETRY_NS = 2'000'000;
constexpr int64_t CLOCK_WAIT_NS = 500'000'000;

} // namespace

void Stream::Planner::sendHalt() {
  haltInFlight = true;
  delivery.halt();
}

void Stream::Planner::pollState(int64_t host) {
  if (stateInFlight || hostProbes.stale())
    return;
  const bool due = host - lastStateSentNs >= STATE_PERIOD_NS ||
                   (stateWanted && host - lastStateSentNs >= STATE_RETRY_NS);
  if (!due)
    return;
  stateInFlight = true;
  stateWanted = false;
  lastStateSentNs = host;
  delivery.state(host);
}

bool Stream::Planner::clockTight(int64_t host) {
  if (!answered)
    return false;
  if (s.clock_.errorUs(host) < s.options_.leadUs + TRIGGER_FREEZE_US) {
    settled();
    return true;
  }
  settlingNs = settlingNs ? settlingNs : host;
  stateWanted = true;
  pollState(host);
  if (host - settlingNs > CLOCK_WAIT_NS) {
    if (!settling) {
      settle(true);
      fault("clockSettling", -1, "the controller answers too slowly to time a trigger");
    }
    giveUpWaiting(false);
  }
  return false;
}

void Stream::Planner::settled() {
  settlingNs = 0;
  if (settling)
    settle(false);
}

void Stream::Planner::settle(bool still) {
  settling = still;
  std::scoped_lock lk(s.metricsMtx_);
  s.metrics_.settling = still;
}

void Stream::Planner::expose(const ExposeRequest &request, uint64_t requestId) {
  waiting.emplace_back(requestId, request);
}

void Stream::Planner::cancelExposure(uint64_t requestId) {
  const auto it = std::ranges::find(waiting, requestId, [](const auto &w) { return w.first; });
  if (it == waiting.end())
    return triggers.cancel(requestId);
  if (!it->second.everyUs)
    triggers.refuse(it->second, requestId);
  waiting.erase(it);
}

void Stream::Planner::giveUpWaiting(bool all) {
  std::erase_if(waiting, [&](const auto &w) {
    if (!w.second.everyUs)
      triggers.refuse(w.second, w.first);
    return all || !w.second.everyUs;
  });
}

void Stream::Planner::onStateReply(const std::optional<Packet::State> &st, int64_t asked, int64_t received) {
  stateInFlight = false;
  count(&Metrics::statePackets);
  if (!st)
    return;
  s.clock_.add(asked, received, st->now);
  onState(*st, asked, received, false);
}

void Stream::Planner::onTriggers(uint32_t firstId, const std::vector<Trigger> &chunk, bool resent,
                                 const Controller::Result<Packet::TriggersAck> &r, int64_t sent,
                                 int64_t received) {
  if (r.ok())
    s.clock_.add(sent, received, r.ack.now);
  triggers.replied(firstId, chunk, r.response, r.ack.tail_id, resent);
}

void Stream::Planner::onSegments(int e, const SegmentPacket &out, const Controller::Result<Packet::SegmentsAck> &r,
                int64_t sent, int64_t received) {
  LaneCtl &l = lanes[e];
  const Controller::Response &res = r.response;
  l.queue.answered(out);
  reserve.replied(sent, received);
  const LaneRepair::Reply reply = l.repair.reply(
      out, res, sent, received, l.resync, l.snapshot && !headLead.longest(), l.queue.sends());
  if (r.ok())
    s.clock_.add(sent, received, r.ack.now);
  switch (reply.verdict) {
  case LaneRepair::Verdict::Taken:
    if (!reply.held.empty()) {
      reserve.replied(l.repair.lostSentNs(), received);
      if (reply.held.front().head)
        l.snapshot.reset();
    }
    for (const SegmentPacket &held : reply.held)
      s.journal_->record(e, held);
    s.journal_->record(e, out);
    l.queue.reported(r.ack.playing_seq, r.ack.tail_seq, r.ack.free);
    if (out.head) {
      l.snapshot.reset();
      headLead.held();
    }
    return;
  case LaneRepair::Verdict::Unknown:
    stateWanted = true;
    return;
  case LaneRepair::Verdict::Moot:
    return;
  case LaneRepair::Verdict::Retry:
    takeBack(e, out.tStart);
    doubleLead();
    return;
  case LaneRepair::Verdict::Restart:
    break;
  }
  if (reply.orphan)
    return markResync(e, "continuation of a refused head");
  if (res.failure != Failure::Rejected)
    return markResync(e, refusal(res));
  const bool drops = l.repair.hopeless() && l.program.kind != Program::Kind::Idle;
  if (drops) {
    s.dropped(e, l.program);
    l.program = {};
  }
  if (blamed(res.status) || drops) {
    FaultRecord rec;
    rec.source = FaultRecord::Source::Controller;
    rec.kind = "refused";
    rec.lane = e;
    rec.detail = refusal(res);
    rec.value = int32_t(res.status);
    rec.seq = out.firstSeq;
    report(std::move(rec));
  }
  std::string why = refusal(res);
  if (res.status == Status::Late) {
    char timing[160];
    std::snprintf(timing, sizeof timing, " (a %s for %.0f us after it was sent, answered after %lld us, planned in %.0f us, %s)",
                  out.head ? "head" : "continuation", double(out.tStart) - s.clock_.toController(sent),
                  (long long)((received - sent) / 1000), planning.lastUs, l.snapshot ? "retryable" : "not retryable");
    why += timing;
  }
  markResync(e, why);
  if (touring && out.head && res.status == Status::Late && headLead.longest())
    cannotMeetLead(planning.lastUs);
}

void Stream::Planner::onHalt(const Controller::Result<Packet::HaltAck> &r, int64_t sent, int64_t received) {
  if (!r.ok() && r.response.failure == Failure::Lost)
    return sendHalt();
  haltInFlight = false;
  if (!r.ok()) {
    fault("halt", -1, refusal(r.response));
    answered = true;
    return;
  }
  s.clock_.add(sent, received, r.ack.now);
  answered = true;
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
  const LaneConfig c = config(e);
  if (judged)
    for (const Mirror::Plant &a : lanes[e].lane->modelled() ? c.plant : c.nominal)
      tail = std::max(tail, Mirror::settleUs(a));
  // The last sample is held from then on: the mirror shown has come to rest by it.
  const uint64_t settled = braked->restUs + uint64_t(tail);
  const std::vector<MirrorSample> mirror =
      judged ? reportedMirror(e, changes, settled + MIRROR_STEP_US, t0,
                              [&](double t) { return commandAt(braked->path, t); })
             : sampleMirror(changes, settled + MIRROR_STEP_US, [&](double t) {
                 return Vec2{commandAt(braked->path, t - lag.x).x, commandAt(braked->path, t - lag.y).y};
               });
  s.journal_->brake(e, std::move(braked->path), changes, mirror);
}

void Stream::Planner::onState(const Packet::State &st, int64_t asked, int64_t received, bool pushed) {
  state = st;
  lastStateNs = received;
  const bool wentOff = enabled && !st.enabled;
  enabled = st.enabled != 0;
  if (const auto said = Profile(st.profile); enabled && said <= Profile::Lifted && said != profile && asked >= grantedNs) {
    {
      std::scoped_lock lk(s.configMtx_);
      s.askedProfile_ = said;
    }
    setProfile(said);
  }
  for (int e = 0; e < 2; e++) {
    LaneCtl &l = lanes[e];
    l.braking = st.lanes[e].flags & Packet::LANE_BRAKING;
    const Packet::LaneStatus &status = st.lanes[e];
    const bool settled = !l.queue.inFlight();
    l.queue.reported(status.playing_seq, settled ? status.tail_seq : l.queue.tail(), status.free);
    if (settled)
      l.rest = Point16{status.x, status.y};
    // The outputs of a controller that is off say nothing of where a brake came to rest.
    if (enabled && l.brake && l.rest && !l.braking && asked > l.brake->reportedNs) {
      endWithBrake(e, l.brake->t0, *l.rest, l.brake->hold);
      l.brake.reset();
    }
    if (wentOff) {
      endWithBrake(e, st.now, Point16{0, 0}, false);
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
      [&](bool headHeld) { return now() + (headHeld ? s.options_.leadUs : headLead.us()); }, bool(l.snapshot));
  for (const SegmentPacket &packet : found.held)
    s.journal_->record(e, packet);
  if (!found.held.empty() && found.held.front().head) {
    l.snapshot.reset();
    headLead.held();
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
      lanes[k].ask(Replan::Apply);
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
  // Of a stop the host has told of, the controller only corrects where it was.
  const bool told = K(f.kind) == K::Underrun && rec.lane >= 0 && lanes[rec.lane].resync &&
                    lanes[rec.lane].resyncWhy == "underrun";
  if (told) {
    if (auto &brake = lanes[rec.lane].brake)
      brake->t0 = f.at;
    return;
  }
  publish(rec);
  const bool underrun = K(f.kind) == K::Underrun;
  if (underrun) {
    count(&Metrics::underruns);
    if (rec.lane >= 0) {
      // Planned past the fault: the controller lacked what was sent;
      // short of it: the planner fell behind.
      const LaneCtl &l = lanes[rec.lane];
      WARN("Motion underrun on lane %c: planned %.1f ms past it, %zu packets with a lost "
           "reply, %u in flight, service gap %.1f ms, reply wait %.1f ms, reserve %.1f ms",
           "LR"[rec.lane], (double(l.lane->tail().t_us) - double(f.at)) / 1e3, l.repair.lost(),
           l.queue.inFlight(), reserve.stallUs() / 1e3, reserve.replyUs(received) / 1e3, reserveUs() / 1e3);
    }
  }
  const uint8_t stopped = stoppedBy(K(f.kind), rec.lane);
  for (int e = 0; e < 2; e++)
    if (stopped & (1 << e))
      markResync(e, K(f.kind) == K::LateSplice ? "late splice" : rec.kind);
  if (!underrun)
    return;
  // An output that is off rests at 0/0 already.
  if (rec.lane >= 0 && enabled)
    lanes[rec.lane].brake = LaneCtl::Brake{f.at, false, received};
  starvedTour(received);
}

void Stream::Planner::reportSilentStops(double n) {
  for (int e = 0; e < 2; e++) {
    LaneCtl &l = lanes[e];
    const Tail tail = l.lane->tail();
    if (!l.live || l.resync || l.faulted || l.queue.inFlight() || tail.join.moving() ||
        double(tail.t_us) >= n)
      continue;
    const Vec2 missed = l.lane->at(n) - l.lane->at(double(tail.t_us));
    if (std::max(std::fabs(missed.x), std::fabs(missed.y)) < 1)
      continue;
    Packet::Fault f{};
    f.kind = uint8_t(Packet::FaultKind::Underrun);
    f.lane = uint8_t(e);
    f.count = 1;
    f.at = tail.t_us;
    f.seq = l.queue.tail() - 1;
    // As if told when it stopped: a STATE asked for since gives its rest.
    onFault(f, s.clock_.toHost(double(tail.t_us)));
  }
}

} // namespace Motion
