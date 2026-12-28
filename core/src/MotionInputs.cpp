// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include "MotionPlanner.h"

#include <cstdio>

#include "utils/debug.h"

namespace Motion {

namespace {

// How close a track sample moved inward comes to where the lanes stop
// taking it: 0.04 px of the wide camera.
constexpr double SHIFT_RESOLUTION_RAD = 2e-5;

} // namespace

void Stream::Planner::dropVisits() {
  pendingVisits.reset();
  nextVisits = nullptr;
}

void Stream::Planner::endTour(uint8_t keep) {
  if (!touring)
    return;
  touring = false;
  for (int e = 0; e < 2; e++)
    if (!(keep & (1 << e)))
      lanes[e].program = {};
  for (auto &l : lanes) {
    if (l.lane)
      l.lane->setScanTurns(true);
    clearFault(l);
    l.ask(Replan::Apply);
  }
}

void Stream::Planner::setPrograms(uint8_t eyes, const Program (&programs)[2]) {
  dropVisits();
  double expected = 0;
  for (int e = 0; e < 2; e++)
    if ((eyes & (1 << e)) && programs[e].prepared)
      expected += programs[e].prepared->drawUs;
  if (const Trial t = timed([&] { return tryPrograms(eyes, programs); }, expected); t.fault != Fault::None)
    return refuse(t);
  resumable |= touring;
  endTour(eyes);
  for (int e = 0; e < 2; e++) {
    if (!(eyes & (1 << e)))
      continue;
    lanes[e].program = programs[e];
    lanes[e].requested = true;
    lanes[e].retracks.clear();
    clearFault(lanes[e]);
    lanes[e].ask(Replan::Apply);
  }
  recoast();
}

void Stream::Planner::recoast() {
  std::vector<std::pair<uint32_t, TrackEntry>> cut;
  for (const auto &[id, entry] : tracks) {
    Track measured = track(id, entry);
    if (!shapesOn(0, id, *lanes[0].lane).empty() || !shapesOn(1, id, *lanes[1].lane).empty())
      if (takes(id, measured).fault != Fault::None || measured.max_age_us < entry.input.maxAgeUs)
        cut.push_back({id, entry});
  }
  for (const auto &[id, entry] : cut)
    setTrack(id, entry.input, entry.update);
}

void Stream::Planner::setCalibration(CalibrationInput c) {
  recalibration.reset();
  const auto shaped = [](const auto &x) { return x.shape.kind != Shape::Kind::None; };
  if (!std::any_of(std::begin(lanes), std::end(lanes),
                   [&](const LaneCtl &l) { return shaped(l.program); }) &&
      !(touring && std::any_of(visitTable.begin(), visitTable.end(), shaped)))
    return calibrate(std::move(c));
  auto job = std::make_shared<Recalibration>();
  job->profile = profile;
  job->visitGen = visitGen;
  if (touring)
    job->visits = visitTable;
  for (const VisitRequest &v : job->visits)
    job->aims.push_back({referenceOf(v), referenceOf(v)});
  for (int e = 0; e < 2; e++) {
    job->lanes[e] = laneConfig(c, profile, e, jumps.quality, !touring);
    job->programs[e] = lanes[e].program;
    job->refs[e] = referenceOf(lanes[e].program);
  }
  job->calibration = std::move(c);
  recalibration = job;
  s.host_.background([job] {
    const uint64_t generation = job->calibration.generation;
    const uint32_t lead = leadOf(job->calibration, job->profile);
    for (int e = 0; e < 2; e++) {
      const Lane lane(job->lanes[e]);
      for (size_t i = 0; i < job->visits.size(); i++)
        if (job->visits[i].eyes & (1 << e))
          job->visits[i].drawn[e] =
              drawnBy(lane, job->aims[i][size_t(e)], job->visits[i], lead, generation, job->profile);
      Program &p = job->programs[e];
      if (p.shape.kind != Shape::Kind::None &&
          lane.closest(job->refs[e], p.fastestPeriodUs) == Fault::None)
        p.prepared = Program::Prepared{generation, job->profile, job->refs[e].shape};
    }
    job->done.store(true, std::memory_order_release);
  });
}

void Stream::Planner::foundShapes() {
  if (!recalibration || !recalibration->done.load(std::memory_order_acquire))
    return;
  const auto job = std::move(recalibration);
  recalibration.reset();
  const uint64_t generation = job->calibration.generation;
  if (touring && visitGen == job->visitGen && !job->visits.empty())
    visitTable = std::move(job->visits);
  // A program set since then came with its shape.
  for (int e = 0; e < 2; e++)
    if (auto &p = lanes[e].program.prepared; p && p->generation < generation)
      p = job->programs[e].prepared;
  calibrate(std::move(job->calibration));
}

void Stream::Planner::calibrate(CalibrationInput c) {
  calibration = std::move(c);
  for (auto &l : lanes) {
    clearFault(l);
    l.recalibrate = true;
    l.ask(Replan::Apply);
  }
}

bool Stream::Planner::drawPast(double costUs) {
  if (anyHead())
    return false;
  reserve.served(hostNow());
  const double n = now();
  refill(n);
  extend(n, uint64_t(n) + std::max(lowWaterUs(0), lowWaterUs(1)) + uint64_t(costUs));
  for (int e = 0; e < 2; e++)
    if (!lanes[e].resync)
      enqueue(e, lanes[e].lane->take(), false);
  flush();
  return true;
}

void Stream::Planner::setProfile(Profile p) {
  if (p == profile)
    return;
  profile = p;
  {
    std::scoped_lock lk(s.configMtx_);
    s.profile_ = p;
  }
  {
    std::scoped_lock lk(s.metricsMtx_);
    s.metrics_.profile = p;
  }
  for (auto &l : lanes) {
    clearFault(l);
    l.recalibrate = true;
    l.ask(Replan::Apply);
  }
}

void Stream::Planner::retrack(LaneCtl &l, const Track &measured) {
  const auto it = std::find_if(l.retracks.begin(), l.retracks.end(),
                               [&](const Track &t) { return t.id == measured.id; });
  if (it == l.retracks.end())
    l.retracks.push_back(measured);
  else
    *it = measured;
}

Stream::Planner::Trial Stream::Planner::takes(uint32_t id, Track &measured) const {
  // Every lane brakes the coast within its range, since either may follow
  // the track later; only a lane following it now refuses it.
  Trial t;
  for (int e = 0; e < 2 && t.fault == Fault::None; e++) {
    const LaneCtl &l = lanes[e];
    const std::optional<Lane> fresh =
        l.recalibrate ? std::optional<Lane>(config(e)) : std::nullopt;
    const Lane &lane = fresh ? *fresh : *l.lane;
    const Fault f = lane.coast(measured);
    if (follows(e, id))
      t = {f, e, -1};
    // A shape drawn on the track brakes within the range too: the coast
    // is shortened for it.
    for (const auto &[shape, index] : shapesOn(e, id, lane))
      if (t.fault == Fault::None)
        if (const Fault g = lane.coast(measured, shape); g != Fault::None)
          t = {g, e, index};
  }
  if (t.fault != Fault::None)
    return t;
  return tryTrack(measured);
}

bool Stream::Planner::reaches(uint32_t id, const Track &measured) const {
  for (int e = 0; e < 2; e++)
    if (follows(e, id) && lanes[e].lane->leavesRange({Target::tracked(measured)}))
      return false;
  return true;
}

bool Stream::Planner::inward(uint32_t id, Track &measured, const Track &before) const {
  const Vec2 back = before.at(double(measured.t_ref_us)) - measured.direction;
  for (const Vec2 velocity : {measured.velocity, Vec2{}})
    for (const Vec2 axes : {Vec2{1, 0}, Vec2{0, 1}, Vec2{1, 1}}) {
      Track in = measured, out = measured;
      in.velocity = out.velocity = velocity;
      in.direction = measured.direction + Vec2{axes.x * back.x, axes.y * back.y};
      if (takes(id, in).fault != Fault::None)
        continue;
      if (takes(id, out).fault == Fault::None)
        in = out;
      while (peak(out.direction - in.direction) > SHIFT_RESOLUTION_RAD) {
        Track mid = out;
        mid.direction = (in.direction + out.direction) / 2.0;
        (takes(id, mid).fault == Fault::None ? in : out) = mid;
      }
      measured = in;
      return true;
    }
  return false;
}

void Stream::Planner::setTrack(uint32_t id, TrackInput input, uint64_t update) {
  const bool first = !tracks.count(id);
  Track measured = track(id, {input, update});
  Trial t = takes(id, measured);
  // A sample at a position the lanes reach whose path or shape would leave
  // the range is drawn where they still take it, or else held back (the
  // previous measurement stays), rather than refused.
  const bool shifted = t.fault == Fault::Range && !first && reaches(id, measured);
  if (shifted) {
    count(&Metrics::trackShifts);
    const Track original = measured;
    if (!inward(id, measured, track(id, tracks[id]))) {
      std::scoped_lock lk(s.configMtx_);
      s.tracks_[id] = tracks[id].input;
      return;
    }
    t = {};
    input.direction = measured.direction;
    input.velocity = measured.velocity;
    joiner.shifted(update, original);
  }
  input.maxAgeUs = measured.max_age_us;
  if (shifted) {
    std::scoped_lock lk(s.configMtx_);
    s.tracks_[id] = input;
  }
  if (t.fault != Fault::None) {
    std::scoped_lock lk(s.configMtx_);
    if (first)
      s.tracks_.erase(id);
    else
      s.tracks_[id] = tracks[id].input;
    return refuse(t);
  }
  tracks[id] = {input, update};
  if (touring) {
    for (const VisitRequest &v : visitTable)
      if (v.aim.track == id) {
        // A first sample brings the visits waiting for it into the tour.
        for (auto &l : lanes) {
          retrack(l, measured);
          l.ask(first ? Replan::Apply : Replan::Bind);
        }
        return;
      }
    return;
  }
  for (auto &l : lanes)
    if (l.program.kind != Program::Kind::Idle && l.program.aim.track == id) {
      retrack(l, measured);
      // A follow applied before its track existed holds; a scan is drawn about
      // its aim's own target.
      l.ask(first ? Replan::Apply : Replan::Splice);
    }
}

bool Stream::Planner::flies(uint32_t id, uint64_t update, Vec2 direction) const {
  const auto t = tracks.find(id);
  if (t == tracks.end() || t->second.update != update || t->second.input.direction.x != direction.x ||
      t->second.input.direction.y != direction.y || !enabled || haltInFlight || hostStale)
    return false;
  return std::any_of(std::begin(lanes), std::end(lanes), [&](const LaneCtl &l) {
    return l.program.kind != Program::Kind::Idle && l.program.aim.track == id && !l.resync && !l.faulted;
  });
}

void Stream::Planner::setVisits(std::vector<VisitRequest> list, bool repeatTour, Jumps tourJumps) {
  for (size_t i = 0; i < list.size(); i++)
    if (list[i].shape.invalid())
      return refuse({Fault::Shape, -1, int32_t(i)});
  if (std::any_of(std::begin(lanes), std::end(lanes),
                  [](const LaneCtl &l) { return l.resync || l.recalibrate; })) {
    dropVisits();
    return acceptVisits(std::move(list), repeatTour, tourJumps);
  }
  if (pendingVisits) {
    nextVisits = [this, list = std::move(list), repeatTour, tourJumps] { setVisits(list, repeatTour, tourJumps); };
    return;
  }
  auto job = std::make_shared<VisitTrial>();
  job->left = std::make_unique<Lane>(*lanes[0].lane);
  job->right = std::make_unique<Lane>(*lanes[1].lane);
  job->left->isolate();
  job->right->isolate();
  for (Lane *lane : {job->left.get(), job->right.get()}) {
    lane->setQuality(tourJumps.quality);
    lane->setScanTurns(false);
  }
  job->jumps = tourJumps;
  job->visits = visitsOf(list, 0, repeatTour);
  job->repeat = repeatTour;
  job->now = now();
  job->lead = spliceLeadUs + uint32_t(planCostUs);
  pendingVisits = PendingVisits{std::move(list), repeatTour, tourJumps, job};
  s.host_.background([job, &host = s.host_] {
    const int64_t start = host.nowNs();
    job->result = tryVisits(*job->left, *job->right, job->now, job->lead, job->visits, job->repeat,
                            job->jumps);
    job->costUs = double(host.nowNs() - start) / 1e3;
    job->done.store(true, std::memory_order_release);
  });
}

void Stream::Planner::triedVisits() {
  if (!pendingVisits || !pendingVisits->job->done.load(std::memory_order_acquire))
    return;
  PendingVisits pending = std::move(*pendingVisits);
  pendingVisits.reset();
  planning.trialMaxUs = std::max(planning.trialMaxUs, pending.job->costUs);
  // The trial planned the tour the replan restarts: its cost leads that replan.
  tourCostUs = std::max(tourCostUs, 1.5 * pending.job->costUs);
  lanes[0].lane->adopt(*pending.job->left);
  lanes[1].lane->adopt(*pending.job->right);
  const auto next = std::exchange(nextVisits, nullptr);
  if (pending.job->result.fault == Fault::None)
    acceptVisits(std::move(pending.list), pending.repeat, pending.jumps);
  else if (!next)
    refuse(pending.job->result);
  if (next)
    next();
}

bool Stream::Planner::flying() const {
  return touring && repeat && !visitTable.empty() &&
         std::none_of(std::begin(lanes), std::end(lanes), [&](const LaneCtl &l) {
           return l.resync || l.faulted || l.recalibrate || l.asked > Replan::Bind;
         });
}

void Stream::Planner::acceptVisits(std::vector<VisitRequest> list, bool repeatTour, Jumps tourJumps) {
  const bool succeeds = flying() && repeatTour && !list.empty() && list.size() <= visitTable.size();
  visitTable = std::move(list);
  jumps = tourJumps;
  if (tour)
    tour->setJumps(jumps);
  for (auto &l : lanes)
    if (l.lane) {
      l.lane->setQuality(jumps.quality);
      l.lane->setScanTurns(visitTable.empty());
    }
  resumable = false;
  visitGen++;
  rotation = 0;
  if (succeeds) {
    tour->succeed(rotatedVisits());
    recoast();
    return newTour();
  }
  visitsRequested = true;
  repeat = repeatTour;
  touring = !visitTable.empty();
  for (auto &l : lanes) {
    l.program = {};
    l.retracks.clear();
    clearFault(l);
    l.ask(Replan::Apply);
  }
  recoast();
}

void Stream::Planner::newTour() {
  for (LaneCtl &l : lanes) {
    l.applied = {};
    l.revision++;
    l.commandPeak = {};
    l.timing.reset();
    l.timingJob.reset();
  }
}

void Stream::Planner::halt() {
  dropVisits();
  endTour(0);
  resumable = false;
  for (auto &l : lanes) {
    l.program = {};
    l.retracks.clear();
    clearFault(l);
    l.asked = Replan::None;
  }
  triggers.drop();
  sendHalt();
}

void Stream::Planner::haltLane(int e) {
  dropVisits();
  endTour(0);
  resumable = false;
  LaneCtl &l = lanes[e];
  l.program = {};
  l.retracks.clear();
  clearFault(l);
  l.ask(Replan::Apply);
  triggers.cancelCamera(camerasOf(uint8_t(1 << e)));
}

void Stream::Planner::refuse(const Trial &t) {
  std::optional<uint64_t> kept;
  if (t.lane >= 0)
    kept = lanes[size_t(t.lane)].revision;
  fault("plan", t.lane, faultName(t.fault), int32_t(t.fault), 0, t.index, kept);
}

Stream::Planner::Trial Stream::Planner::tryPrograms(uint8_t eyes, const Program (&programs)[2]) const {
  const double n = now();
  for (int e = 0; e < 2; e++) {
    const LaneCtl &l = lanes[e];
    const Program &p = programs[e];
    if (!(eyes & (1 << e)) || p.kind == Program::Kind::Idle)
      continue;
    if (l.resync || l.recalibrate) {
      const Lane fresh(config(e));
      Fault f = Fault::None;
      const Reference ref = preparedOf(p, fresh, f);
      if (f == Fault::None && fresh.leavesRange(ref))
        f = Fault::Range;
      if (f != Fault::None)
        return {f, e, -1};
      continue;
    }
    Lane lane(*l.lane);
    lane.setScanTurns(true);
    uint64_t at = 0;
    if (lane.splice(uint64_t(n), spliceLeadUs + uint32_t(planCostUs), at) != Fault::None)
      continue;
    Fault f = Fault::None;
    const Reference ref = preparedOf(p, lane, f);
    if (f == Fault::None)
      f = lane.follow(ref, at);
    if (f == Fault::None)
      f = lane.extend(lane.landing(double(at)) +
                      std::min<uint64_t>(ref.shape.period(), CHECK_SPAN_US) + HEAD_HORIZON_US);
    if (f != Fault::None)
      return {f, e, -1};
  }
  return {};
}

bool Stream::Planner::follows(int e, uint32_t id) const {
  if (touring)
    return std::any_of(visitTable.begin(), visitTable.end(), [&](const VisitRequest &v) {
      return (v.eyes & (1 << e)) && v.aim.track == id;
    });
  const LaneCtl &l = lanes[size_t(e)];
  return l.program.kind != Program::Kind::Idle && l.program.aim.track == id;
}

std::vector<std::pair<Shape, int32_t>> Stream::Planner::shapesOn(int e, uint32_t id, const Lane &lane) const {
  std::vector<std::pair<Shape, int32_t>> out;
  if (touring) {
    for (size_t i = 0; i < visitTable.size(); i++) {
      const VisitRequest &v = visitTable[i];
      if ((v.eyes & (1 << e)) && v.aim.track == id && v.shape.kind != Shape::Kind::None)
        out.push_back({drawnOf(v, e).shape, int32_t(i)});
    }
    return out;
  }
  const LaneCtl &l = lanes[e];
  if (l.program.kind == Program::Kind::Idle || l.program.aim.track != id)
    return out;
  Fault f = Fault::None;
  const Reference ref = preparedOf(l.program, lane, f);
  if (f == Fault::None && ref.shape.kind != Shape::Kind::None)
    out.push_back({ref.shape, -1});
  return out;
}

Stream::Planner::Trial Stream::Planner::tryTrack(const Track &measured) const {
  for (int e = 0; e < 2; e++) {
    const LaneCtl &l = lanes[e];
    const auto check = [&](const Lane &lane) -> Trial {
      if (touring) {
        for (size_t i = 0; i < visitTable.size(); i++) {
          const VisitRequest &v = visitTable[i];
          if (!(v.eyes & (1 << e)) || v.aim.track != measured.id)
            continue;
          // Its shape as drawn, where the track was sampled and where its
          // coast ends.
          const Shape shape = drawnOf(v, e).shape;
          Track end = measured;
          end.direction = measured.at(double(measured.t_ref_us) + measured.max_age_us +
                                      measured.brake_us / 2.0);
          for (const Track &t : {measured, end})
            if (lane.leavesRange({Target::tracked(t), shape}))
              return {Fault::Range, e, int32_t(i)};
        }
        return {};
      }
      if (l.program.kind == Program::Kind::Idle || l.program.aim.track != measured.id)
        return {};
      Fault f = Fault::None;
      Reference ref = preparedOf(l.program, lane, f);
      ref.target = Target::tracked(measured);
      if (f == Fault::None && lane.leavesRange(ref))
        f = Fault::Range;
      return {f, e, -1};
    };
    const Trial t = l.recalibrate ? check(Lane(config(e))) : check(*l.lane);
    if (t.fault != Fault::None)
      return t;
  }
  return {};
}

} // namespace Motion
