// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include "MotionPlanner.h"

#include <cstring>
#include <cstdio>

#include "utils/debug.h"

namespace Motion {

namespace {

// A binding, refill included, takes at most this share of the planner
// thread: samples meanwhile supersede the one pending.
constexpr double BIND_SHARE = 1.0 / 3;
constexpr uint64_t RETIRE_US = 50'000;
// Spacing of the checks of planned motion against a new exposure window.
constexpr uint64_t WINDOW_STEP_US = 100;
constexpr int64_t RETRY_MAX_NS = 2'000'000'000;
constexpr int64_t RETRY_CLEAN_NS = 2'000'000'000;
// Fitted past a brake's landing so the lane ends at rest.
constexpr uint64_t REST_US = 5000;
// A flat segment that ends a queue at rest.
constexpr uint64_t REST_SEGMENT_US = 1000;
// Underruns of a starved tour before it stops (Planner::starvedTour).
constexpr int STARVED_TOURS = 3;
// Restarts in a row, each within RESTART_CLEAN_NS of the last, before a
// tour stops: it would only fault the same way again.
constexpr int RESTARTED_TOURS = 5;

} // namespace

const char *faultName(Fault f) {
  switch (f) {
  case Fault::None: return "None";
  case Fault::Duration: return "Duration";
  case Fault::Range: return "Range";
  case Fault::Slew: return "Slew";
  case Fault::Accel: return "Accel";
  case Fault::Join: return "Join";
  case Fault::Accuracy: return "Accuracy";
  case Fault::Late: return "Late";
  case Fault::Shape: return "Shape";
  }
  return "Unknown";
}

Mirror::Plant nominalPlant(Profile profile) {
  return Mirror::nominal(profile == Profile::Lifted ? Protocol::Limits::LIFTED_FILTER_HZ_MAX
                                                    : Protocol::Limits::BASELINE_FILTER_HZ);
}

// How far the command of an unmodelled profile leads the mirror: the
// nominal plant's lag; 0 when the calibration models the plant.
uint32_t leadOf(const CalibrationInput &calibration, Profile profile) {
  const int p = profile == Profile::Lifted ? 1 : 0;
  for (const auto &eye : calibration.plants[p])
    for (const Mirror::Plant &axis : eye)
      if (!axis.ideal())
        return 0;
  const Mirror::Plant n = nominalPlant(profile);
  double c[Mirror::MAX_ORDER + 1];
  Mirror::inverse(n, c);
  return uint32_t(std::ceil(c[1] + std::max(0.0f, n.delay_us)));
}

LaneConfig laneConfig(const CalibrationInput &calibration, Profile profile, int e,
                      double quality, bool scanTurns) {
  LaneConfig c;
  c.quality = quality;
  c.scan_turns = scanTurns;
  c.eye = e ? Eye::R : Eye::L;
  c.model = calibration.eyes[e];
  c.geometry = calibration.geometry;
  const int p = profile == Profile::Lifted ? 1 : 0;
  c.limits = calibration.limits[p][e];
  c.plant[0] = calibration.plants[p][e][0];
  c.plant[1] = calibration.plants[p][e][1];
  c.spread[0] = calibration.spreads[e][0];
  c.spread[1] = calibration.spreads[e][1];
  c.nominal[0] = c.nominal[1] = nominalPlant(profile);
  c.blend_periods = calibration.blendPeriods;
  // The controller's brakes (firmware Motion.cpp, Guard.cpp).
  c.brake.shaped = profile == Profile::Lifted;
  c.brake.clamp_d = calibration.controllerRange[e];
  c.brake.decel_d_per_us2 = double(L::ACCELERATION_D_PER_MS2) / 1e6;
  for (int k = 0; k < 2; k++) {
    const Mirror::Plant &a = calibration.plants[1][e][k];
    if (c.brake.shaped)
      c.brake.run_us[k] = Mirror::shapedBrake(a.resonance_hz, a.q).run_us;
  }
  return c;
}

void applyMirrors(const ::Calibration::Mirror (&m)[2], CalibrationInput &c) {
  uint16_t lifted = L::LIFTED_FILTER_HZ_MAX;
  for (const ::Calibration::Mirror &record : m)
    lifted = std::min(lifted, record.filter.profile_hz[size_t(Profile::Lifted)]);
  const uint16_t settings[PROFILES] = {L::BASELINE_FILTER_HZ, lifted};
  for (int e = 0; e < 2; e++) {
    for (int p = 0; p < PROFILES; p++) {
      c.plants[p][e][0] = Mirror::plant(m[e], m[e].x, settings[p]);
      c.plants[p][e][1] = Mirror::plant(m[e], m[e].y, settings[p]);
    }
    c.spreads[e][0] = Mirror::spread(m[e].x);
    c.spreads[e][1] = Mirror::spread(m[e].y);
    const float range = m[e].voltage_limit * L::D_PER_VOLT;
    if (range < c.controllerRange[e])
      c.controllerRange[e] = int16_t(range);
    for (auto &profile : c.limits)
      if (range < profile[e].range_d)
        profile[e].range_d = int16_t(range);
    Limits &l = c.limits[size_t(Profile::Lifted)][e];
    l.headroom_d = ::Calibration::headroomD(m[e], l.range_d, L::NEUTRAL_BIAS);
  }
}

void Stream::Planner::rebuildTour() {
  Lane &left = *lanes[0].lane, &right = *lanes[1].lane;
  const PerCamera busy = tour ? tour->busy() : PerCamera{};
  tour = std::make_unique<Tour>(left, right);
  tour->setReadout(readout);
  tour->setJumps(jumps);
  tour->seed(busy);
}

void Stream::Planner::setReadout(const PerCamera &us) {
  readout = us;
  triggers.setReadout(us);
  tour->setReadout(us);
}

uint64_t Stream::Planner::mirrorLead(int e) const {
  const Lane &lane = *lanes[e].lane;
  return forwarded(e) ? 0 : lane.earliest() - lane.tail().t_us + commandLead();
}

bool Stream::Planner::forwarded(int e) const {
  const Lane &lane = *lanes[e].lane;
  return lane.judged() || lane.modelled();
}

Vec2 Stream::Planner::writtenAt(int e, double t) const {
  const LaneCtl &l = lanes[e];
  if (l.written.empty()) {
    const Point16 p = l.lane->tail().p;
    return {double(p.x), double(p.y)};
  }
  return commandAt(l.written, t);
}

void Stream::Planner::warmRecalibrated() {
  for (int e = 0; e < 2; e++) {
    LaneCtl &l = lanes[e];
    if (!l.recalibrate)
      continue;
    const LaneConfig c = config(e);
    const Lane probe(c);
    l.next.reset();
    if (!(probe.judged() || probe.modelled()) || !s.clock_.valid())
      continue;
    l.next.configure(probe.modelled() ? c.plant : c.nominal, L::TICK_US, MIRROR_STEP_US);
    const uint64_t t = uint64_t(std::max(0.0, now()));
    l.next.sample(t, t + MIRROR_STEP_US, WARM_US, [&](double u) { return writtenAt(e, u); });
  }
}

uint32_t Stream::Planner::depth(int e) const {
  if (lanes[e].program.kind != Program::Kind::Scan || touring)
    return s.options_.trackedDepthUs;
  return lanes[e].lane->lapSegments() ? s.options_.repeatedDepthUs : s.options_.periodicDepthUs;
}

void Stream::Planner::drawnPast(int64_t start, double costUs) {
  if (elapsedUs(start) <= costUs)
    reserve.excuse(hostNow());
}

bool Stream::Planner::resting(int e) const {
  Lane &lane = *lanes[e].lane;
  const Tail &tail = lane.tail();
  return !tail.join.moving() && tail.t_us >= lanes[e].queue.sentEndUs() &&
         lane.landing(double(tail.t_us)) <= tail.t_us;
}

bool Stream::Planner::drawsOn(int e, double n) const {
  const LaneCtl &l = lanes[e];
  if (l.resync || double(l.lane->tail().t_us) < n + spliceLeadUs)
    return false;
  return !resting(e) || (active(e) && !l.faulted);
}

bool Stream::Planner::aboutToStand(double n) const {
  const auto stops = [&](int e) { return lanes[e].asked != Replan::None && !active(e); };
  const auto ends = [&](int e) {
    const LaneCtl &l = lanes[e];
    const uint64_t end = l.queue.sentEndUs();
    return !l.resync && (touring || l.asked != Replan::None) && !l.lane->tail().join.moving() &&
           l.lane->tail().t_us == end && double(end) >= n && double(end) < n + spliceLeadUs;
  };
  return (ends(0) || ends(1)) && !stops(0) && !stops(1);
}

Target Stream::Planner::targetOf(const Aim &aim) const {
  if (aim.track) {
    const auto it = tracks.find(*aim.track);
    if (it != tracks.end())
      return Target::tracked(track(*aim.track, it->second));
  }
  return aim.target;
}

uint64_t Stream::Planner::updateOf(const Aim &aim) const {
  if (!aim.track)
    return 0;
  const auto it = tracks.find(*aim.track);
  return it == tracks.end() ? 0 : it->second.update;
}

Reference Stream::Planner::referenceOf(const Program &p) const {
  Reference r{targetOf(p.aim)};
  if (p.kind == Program::Kind::Scan) {
    r.shape = p.shape;
    r.phase_anchor_us = scanAnchorUs(p.phaseAnchorNs);
  }
  return r;
}

uint64_t Stream::Planner::scanAnchorUs(int64_t hostNs) const {
  if (!hostNs || !s.clock_.valid())
    return 0;
  const bool scanning = std::any_of(std::begin(lanes), std::end(lanes),
                                    [](const LaneCtl &l) { return l.program.kind == Program::Kind::Scan; });
  std::scoped_lock lk(s.scanTimesMtx_);
  if (!s.scanTimes_ || !scanning)
    s.scanTimes_ = Stream::ScanTimes{hostNs, s.clock_.toController(hostNs)};
  const auto us = uint64_t(std::max(0.0, s.scanTimes_->toController(hostNs)));
  return us - std::min<uint64_t>(us, commandLead());
}

// ---- planning -----------------------------------------------------------------

uint64_t Stream::Planner::firstOpenUs(const ExposeRequest &r) {
  if (r.atNs) {
    const double open = std::max(0.0, s.clock_.toController(*r.atNs));
    // On a scan a repeating request keeps the scan's time: it opens as far
    // from the anchor as the host asked, the whole number of its periods away
    // that comes nearest to when.
    for (int e = 0; r.everyUs && !touring && e < 2; e++)
      if (const Program &p = lanes[e].program; (eyesOf(r.cameras) & (1 << e)) &&
                                               p.kind == Program::Kind::Scan && p.phaseAnchorNs) {
        const double on = double(scanAnchorUs(p.phaseAnchorNs) + commandLead()) + double(*r.atNs - p.phaseAnchorNs) / 1e3;
        return uint64_t(std::max(0.0, on + std::round((open - on) / r.everyUs) * r.everyUs));
      }
    return uint64_t(open);
  }
  const double n = now();
  uint64_t land = uint64_t(n) + spliceLeadUs;
  for (int e = 0; e < 2; e++)
    if (eyesOf(r.cameras) & (1 << e))
      land = std::max(land, lanes[e].lane->landing(n + spliceLeadUs) + commandLead());
  return land + r.afterSettleUs;
}

void Stream::Planner::keepStill(const Trigger &t) {
  const Window command = commandWindow(t.openUs, t.pulseUs);
  for (int e = 0; e < 2; e++)
    if (eyesOf(t.cameras) & (1 << e)) {
      lanes[e].lane->expose(command);
      if (violates(e, command))
        lanes[e].ask(Replan::Splice);
    }
}

void Stream::Planner::stamp(Trigger &t) const {
  t.calibrationId = calibration.id;
  t.commandLeadUs = commandLead();
  t.profile = profile;
  for (int e = 0; e < 2; e++)
    t.lag[e] = lagOf(e);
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

std::optional<bool> Stream::Planner::onPath(uint8_t cameras, uint64_t open, uint32_t pulse, uint32_t settleUs,
                           bool through) {
  const Window w = commandWindow(open, pulse);
  for (int e = 0; e < 2; e++) {
    if (!(eyesOf(cameras) & (1 << e)))
      continue;
    LaneCtl &l = lanes[e];
    Lane &lane = *l.lane;
    if (l.resync)
      return std::nullopt;
    if (!active(e) && resting(e))
      continue;
    if (l.faulted)
      return false;
    if ((touring ? w.close_us : w.open_us) > lane.tail().t_us)
      return std::nullopt;
    if (through)
      continue;
    const uint64_t landed = std::max(lane.landing(double(w.open_us)), lane.landing(double(w.close_us)));
    if (landed + settleUs > w.open_us)
      return false;
  }
  return true;
}

void Stream::Planner::scheduleRepeats(double n) {
  if (s.clock_.valid())
    triggers.scheduleRepeats(n);
}

bool Stream::Planner::violates(int e, const Window &w) {
  LaneCtl &l = lanes[e];
  if (touring || l.program.aim.track)
    return true;
  Lane &lane = *l.lane;
  if (lane.modelled())
    return false;
  const uint64_t planned = std::min(w.close_us, lane.tail().t_us);
  const double tolerance = lane.config().tolerance.exposed_d;
  const auto &history = lane.history();
  auto g = history.begin();
  for (uint64_t t = w.open_us; t < planned; t += WINDOW_STEP_US) {
    while (g != history.end() && g->t_us + g->segment.duration_us <= t)
      ++g;
    if (g == history.end())
      break;
    if (g->t_us > t)
      continue;
    const Sample q = evaluate(g->p0, g->segment, float(t - g->t_us));
    const Vec2 path = lane.at(double(t));
    if (std::max(std::fabs(q.x - path.x), std::fabs(q.y - path.y)) > tolerance)
      return true;
  }
  return false;
}

void Stream::Planner::hold(uint8_t eyes) {
  Program programs[2];
  const double n = now();
  for (int e = 0; e < 2; e++) {
    if (!(eyes & (1 << e)))
      continue;
    const Tail &tail = lanes[e].lane->tail();
    const Vec2 pose = s.clock_.valid() && started
                          ? intendedMirror(e, n)
                          : Vec2{double(tail.p.x), double(tail.p.y)};
    programs[e].kind = Program::Kind::Follow;
    programs[e].aim.target = Target::code(pose);
  }
  setPrograms(eyes, programs);
}

void Stream::Planner::service() {
  const int64_t host = hostNow();
  // Everything is planned in the controller's time: nothing starts from rest, and
  // no request is taken, until the pair is tight.
  const bool starts = !started || !waiting.empty() || (asked() != Replan::None && resting(0) && resting(1));
  const bool tight = !starts || clockTight(host);
  started = started || tight;
  if (!started)
    return;
  if (!starts)
    settled();
  if (tight)
    for (const auto &[id, request] : std::exchange(waiting, {}))
      triggers.expose(request, id);
  hostGate(host);
  pollState(host);
  if (haltInFlight || hostStale)
    return;
  const double n = now();
  reportSilentStops(n);
  for (int e = 0; e < 2; e++) {
    LaneCtl &l = lanes[e];
    if (n > RETIRE_US)
      l.lane->retire(uint64_t(n) - RETIRE_US);
  }
  joiner.forget(uint64_t(n));
  triggers.retire(n);
  triggers.reportLateOnes(host);
  triggers.reportSkips(n);
  retryFaulted(host);
  scheduleRepeats(n);
  const bool ending = aboutToStand(n);
  const bool resyncing = (lanes[0].resync && active(0)) || (lanes[1].resync && active(1));
  if (resyncing)
    restart(host);
  // A replan starts on queues holding a stall's reserve, so one that
  // overruns its estimate keeps the previous plan flying.
  else if (asked() != Replan::None && (tight || !resting(0) || !resting(1)) && !(binds() && host < bindAtNs) &&
           !anyInFlight() && !tourHeadQueued() && !ending &&
           !lanes[0].repair.lost() && !lanes[1].repair.lost() && (holding(reserveUs()) || !keepFed())) {
    triggers.sync();
    replan();
  }
  // An edit that waits leaves the lanes on their plans.
  else if (asked() <= Replan::Bind || !tight || ending)
    topUp();
  triggers.pruneOffPath();
  flush();
  triggers.sync();
  timeDue();
  foundShapes();
  triedVisits();
  sampleDepth(n);
  for (int e = 0; e < 2; e++) {
    LaneCtl &l = lanes[e];
    l.live = active(e) && !l.resync && !l.faulted && (l.live || drawsOn(e, now()));
  }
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
    fault("hostStale", -1, "host unresponsive; motion halted");
    supersede(LEFT | RIGHT, s.claim(LEFT | RIGHT).of);
    halt();
  } else if (!stale && hostStale) {
    hostStale = false;
  }
  std::scoped_lock lk(s.metricsMtx_);
  s.metrics_.hostAlive = !hostStale;
}

void Stream::Planner::timeDue() {
  for (LaneCtl &l : lanes)
    if (l.timingJob && l.timingJob->done.load(std::memory_order_acquire)) {
      l.timing = l.timingJob->timing;
      l.timingJob.reset();
    }
}

void Stream::Planner::startTiming(LaneCtl &l, const Reference &ref) {
  auto job = std::make_shared<TimingJob>();
  l.timingJob = job;
  s.host_.background([job, config = l.lane->config(), ref, lead = commandLead(),
               asked = l.program.shape, fastest = l.program.fastestPeriodUs.has_value(),
               rule = SweepRule{l.program.sweepToleranceD}] {
    if (ScanTiming t; scanTiming(Lane(config), ref, asked, lead, fastest, rule, t) == Fault::None)
      job->timing = t;
    job->done.store(true, std::memory_order_release);
  });
}

void Stream::Planner::restart(int64_t host) {
  if (anyInFlight() || triggers.sending())
    return;
  for (int e = 0; e < 2; e++) {
    const LaneCtl &l = lanes[e];
    if (!l.resync || !active(e))
      continue;
    if (lastStateNs <= l.resyncSinceNs || !state || !enabled || l.braking ||
        l.queue.playing() != l.queue.tail() || !l.rest) {
      stateWanted = true;
      return;
    }
  }
  // A restart after a halt is the caller's: it neither waits nor counts.
  bool halted = true;
  for (int e = 0; e < 2; e++)
    if (lanes[e].resync && active(e))
      halted = halted && lanes[e].halted;
  if (!halted) {
    if (host < restartAtNs)
      return;
    const bool again = host - restartedNs < RESTART_CLEAN_NS;
    restartBackoffNs = again ? std::clamp(restartBackoffNs * 2, RESTART_FIRST_NS, RESTART_MAX_NS) : 0;
    restartsInRow = again ? restartsInRow + 1 : 1;
    restartedNs = host;
    restartAtNs = host + restartBackoffNs;
  }
  if (!halted) {
    std::string why;
    for (int e = 0; e < 2; e++)
      if (lanes[e].resync && active(e) && !lanes[e].halted)
        why += std::string(why.empty() ? "" : ", ") + "LR"[e] + " " + lanes[e].resyncWhy;
    WARN("Motion restart after %s (backoff %.0f ms)", why.c_str(), double(restartBackoffNs) / 1e6);
    if (touring && restartsInRow >= RESTARTED_TOURS) {
      fault("restart", -1, "the tour restarted " + std::to_string(restartsInRow) + " times in a row after " + why,
            restartsInRow);
      endTour(0);
      restartsInRow = 0;
    }
  }
  const double n = now();
  for (int e = 0; e < 2; e++) {
    LaneCtl &l = lanes[e];
    if (!l.resync || !active(e))
      continue;
    const uint64_t t0 = uint64_t(std::ceil(n)) + spliceLeadUs;
    joiner.resumes(e, t0);
    l.lane = std::make_unique<Lane>(config(e));
    l.response.reset();
    l.queue.clear();
    l.prefix.reset();
    l.snapshot.reset();
    l.lane->reset(*l.rest, t0, l.queue.tail());
    l.queue.restarted();
    l.resync = false;
    l.recalibrate = false;
    l.repair.restarted();
    if (!l.halted)
      count(&Metrics::restarts);
    l.halted = false;
  }
  rebuildTour();
  for (auto &l : lanes)
    l.ask(Replan::Apply);
  replan();
}

Reference Stream::Planner::prepare(int e, Fault &f) const {
  const LaneCtl &l = lanes[e];
  return l.recalibrate ? preparedOf(l.program, Lane(config(e)), f)
                       : preparedOf(l.program, *l.lane, f);
}

Reference Stream::Planner::preparedOf(const Program &program, const Lane &lane, Fault &f) const {
  Reference ref = referenceOf(program);
  f = Fault::None;
  if (ref.shape.kind == Shape::Kind::None)
    return ref;
  const auto &p = program.prepared;
  if (p && holds(*p))
    ref.shape = p->shape;
  else
    f = lane.closest(ref, program.fastestPeriodUs);
  return ref;
}

Stream::Planner::Trial Stream::Planner::tryVisits(Lane &left, Lane &right, double n, uint32_t lead,
                       const std::vector<Visit> &visits, bool repeatTour, Jumps jumps) {
  uint64_t at[2] = {0, 0};
  if (left.splice(uint64_t(n), lead, at[0]) != Fault::None ||
      right.splice(uint64_t(n), lead, at[1]) != Fault::None)
    return {};
  const uint64_t from = std::max(at[0], at[1]);
  Tour tour(left, right);
  tour.setSearch(false);
  tour.setJumps(jumps);
  if (const Fault f = tour.start(visits, repeatTour, from); f != Fault::None)
    return {f, -1, -1};
  if (visits.empty())
    return {};
  // A repeating tour is tried through its second round: the first enters
  // from where the lanes are, later ones from its own last visit.
  constexpr uint64_t STEP_US = 10'000, LIMIT_US = 5'000'000;
  const size_t count = visits.size() * (repeatTour ? 2 : 1);
  for (uint64_t until = from + STEP_US; until < from + LIMIT_US; until += STEP_US) {
    if (const Fault f = tour.extend(until); f != Fault::None)
      return {f, -1, int32_t(offendingVisit(tour, visits, until - STEP_US))};
    const auto &planned = tour.planned();
    if (planned.size() >= count && planned[count - 1].window.close_us <= until)
      break;
  }
  return {};
}

uint32_t Stream::Planner::offendingVisit(const Tour &tour, const std::vector<Visit> &visits,
                               uint64_t from) {
  for (const Exposure &x : tour.planned())
    if (x.window.close_us > from)
      return x.visit_id;
  return visits[tour.planned().size() % visits.size()].id;
}

bool Stream::Planner::apply(int e, uint64_t at) {
  LaneCtl &l = lanes[e];
  // The command never leaves a window open at the splice, nor one of a
  // visit trigger kept: the new program starts at its close.
  for (const Window &w : l.lane->windows())
    if (w.open_us < at && w.close_us > at)
      at = w.close_us;
  at = std::max(at, triggers.visitsCloseUs(camerasOf(uint8_t(1 << e))));
  Fault f = l.preparedFault;
  Reference ref = l.prepared ? *l.prepared : referenceOf(l.program);
  l.prepared.reset();
  l.preparedFault = Fault::None;
  if (waits(l.program)) {
    l.lane->hold(at);
    ref.target = Target::code(l.lane->at(double(l.lane->landing(double(at)))));
  } else if (l.program.kind == Program::Kind::Idle) {
    l.lane->hold(at);
  } else if (f == Fault::None) {
    f = l.lane->follow(ref, at);
  }
  // The head a requested program is sent with must draw too, and so must
  // its landing and a period from where it is spliced now, as its call
  // checked from where it was then.
  if (f == Fault::None && l.requested && l.snapshot)
    f = l.lane->extend(at + HEAD_HORIZON_US);
  if (f == Fault::None && l.requested && l.snapshot && ref.shape.kind != Shape::Kind::None) {
    Lane ahead(*l.lane);
    f = ahead.extend(ahead.landing(double(at)) +
                     std::min<uint64_t>(ref.shape.period(), CHECK_SPAN_US) + HEAD_HORIZON_US);
  }
  if (f != Fault::None && l.requested && l.snapshot) {
    fault("plan", e, faultName(f), int32_t(f), 0, -1, l.revision);
    l.program = l.applied;
    *l.lane = *l.snapshot;
    l.requested = false;
    return false;
  }
  if (f != Fault::None) {
    l.lane->hold(at);
    planFailed(e, f);
  }
  if (l.requested || l.applied.kind != l.program.kind) {
    l.revision++;
    l.commandPeak = {};
  }
  l.timing.reset();
  l.timingJob.reset();
  if (l.program.kind == Program::Kind::Scan) {
    const auto &t = l.program.timed;
    if (t && holds(*t))
      l.timing = t->timing;
    else
      startTiming(l, ref);
  }
  l.applied = l.program;
  l.requested = false;
  joiner.aimed(e, at, ref, updateOf(l.program.aim));
  return true;
}

void Stream::Planner::resumeTour(TriggerSchedule::Plan plan) {
  for (int e = 0; e < 2; e++) {
    LaneCtl &l = lanes[e];
    if (l.snapshot)
      restore(e);
    l.program = l.applied = {};
    l.requested = false;
  }
  triggers.restore(std::move(plan));
  touring = true;
}

void Stream::Planner::restore(int e) {
  LaneCtl &l = lanes[e];
  *l.lane = *l.snapshot;
  if (!l.recalibrated)
    return;
  if (l.prefix)
    unwrite(e, l.prefix->tStart);
  l.prefix.reset();
  l.recalibrate = true;
  l.recalibrated = false;
}

void Stream::Planner::dropPlanned(int e) {
  for (const auto &span : triggers.takeBack(camerasOf(uint8_t(1 << e)), lanes[e].snapshotKey))
    joiner.offPlan(e, span.fromUs, span.untilUs);
}

void Stream::Planner::recalibrate(int e, uint64_t at, uint64_t bridgeUs) {
  LaneCtl &l = lanes[e];
  l.lane->hold(at);
  const uint64_t lead = mirrorLead(e);
  l.lane->extend(std::max<double>(l.lane->landing(double(l.lane->earliest())) + REST_US,
                          double(at + bridgeUs)));
  Replacement braked = l.lane->take();
  Tail tail = l.lane->tail();
  // The fresh lane takes the brake's end at rest: a last control left a
  // unit off by the rounding would end the queue moving before the next head.
  if (!braked.segments.empty() && tail.join.moving()) {
    braked.segments.push_back({uint16_t(REST_SEGMENT_US), tail.p.x, tail.p.y, tail.p.x, tail.p.y,
                               tail.p.x, tail.p.y});
    tail.t_us += REST_SEGMENT_US;
    tail.next_seq++;
  }
  uint64_t end = braked.t_start_us;
  for (const Segment &g : braked.segments)
    end += g.duration_us;
  write(l, braked);
  std::vector<MirrorSample> mirror =
      reportedMirror(e, braked.t_start_us + lead, end + lead, braked.t_start_us,
                     [&](double t) { return writtenAt(e, t); });
  l.response = std::move(l.next);
  l.next.reset();
  auto fresh = std::make_unique<Lane>(config(e));
  fresh->reset(tail.p, tail.t_us, tail.next_seq);
  l.lane = std::move(fresh);
  if (!braked.segments.empty()) {
    if (l.prefix) {
      l.prefix->segments.insert(l.prefix->segments.end(), braked.segments.begin(),
                                braked.segments.end());
      l.prefix->mirror.insert(l.prefix->mirror.end(), mirror.begin(), mirror.end());
    } else {
      l.prefix = Prefix{braked.first_seq, braked.t_start_us, braked.p0,
                        std::move(braked.segments), std::move(mirror)};
    }
  }
  l.recalibrate = false;
  l.recalibrated = true;
}

VisitRequest::Drawn Stream::Planner::drawnOf(const VisitRequest &v, int e) const {
  if (const auto &d = v.drawn[e]; d && holds(*d))
    return *d;
  return *(v.drawn[e] = drawnBy(Lane(config(e)), referenceOf(v), v, commandLead(),
                                calibration.generation, profile));
}

VisitRequest::Drawn Stream::Planner::drawnBy(const Lane &lane, Reference ref, const VisitRequest &v,
                                   uint32_t lead, uint64_t generation, Profile profile) {
  VisitRequest::Drawn d{generation, profile, v.shape, {}};
  if (v.shape.kind != Shape::Kind::None) {
    lane.closest(ref, v.turns());
    d.shape = ref.shape;
    scanTiming(lane, ref, v.shape, lead, v.fastest, v.sweepRule(), d.timing);
  }
  return d;
}

Reference Stream::Planner::referenceOf(const VisitRequest &v) const {
  const Target target = targetOf(v.aim);
  return {v.aim.track && target.kind != Target::Kind::Track ? unsampled(*v.aim.track) : target,
          v.shape, anchorUs(v.phaseAnchorNs)};
}

std::vector<Visit> Stream::Planner::visitsOf(const std::vector<VisitRequest> &table, size_t from,
                            bool repeatTour) const {
  std::vector<Visit> out;
  const size_t n = table.size();
  const size_t count = repeatTour ? n : (from < n ? n - from : 0);
  for (size_t k = 0; k < count; k++) {
    const size_t i = (from + k) % n;
    const VisitRequest &v = table[i];
    // A visit on a track waits for its first sample.
    if (v.aim.track && !tracks.count(*v.aim.track))
      continue;
    Visit visit;
    visit.id = uint32_t(i);
    visit.ref = {targetOf(v.aim), v.shape, anchorUs(v.phaseAnchorNs)};
    visit.eyes = v.eyes;
    visit.settle_us = v.settleUs;
    visit.dwell_us = v.dwellUs;
    visit.cameras = v.cameras;
    visit.pulse_us[1] = v.pulseUs[0];
    visit.pulse_us[2] = v.pulseUs[1];
    visit.code_period_us = v.codePeriodUs;
    visit.code_anchor_us =
        anchorFrom(v.codeAnchorNs ? v.codeAnchorNs : v.phaseAnchorNs, s.clock_);
    visit.deadline_us = v.deadlineUs;
    visit.free_phase = !v.phaseAnchorNs || (v.shape.kind == Shape::Kind::Raster && v.codePeriodUs);
    for (int e = 0; e < 2; e++)
      if (v.eyes & (1 << e)) {
        const VisitRequest::Drawn d = drawnOf(v, e);
        visit.shape[e] = d.shape;
        if (v.shape.kind == Shape::Kind::Raster && !d.timing.sweeps.empty())
          visit.sweep[e] = d.timing.sweeps[0];
      }
    out.push_back(visit);
  }
  return out;
}

void Stream::Planner::bindTracks(const bool (&affected)[2], const uint64_t (&at)[2]) {
  for (int e = 0; e < 2; e++) {
    if (!affected[e])
      continue;
    LaneCtl &l = lanes[e];
    for (const Track &t : l.retracks) {
      const std::optional<uint64_t> from = l.lane->retrack(t, at[e]);
      if (touring && tour)
        tour->retarget(t);
      if (from)
        joiner.aimed(e, *from, {Target::tracked(t)}, tracks.count(t.id) ? tracks[t.id].update : 0);
    }
  }
}

void Stream::Planner::restartTour(uint64_t at) {
  const std::optional<size_t> last = triggers.replanned(at, visitGen);
  // The tour restarts behind every window it keeps opening from the
  // splice on; one open across it holds its eyes until it closes.
  at = std::max(at, triggers.visitsCloseUs(CAMERA_L | CAMERA_C | CAMERA_R, at));
  if (last && !visitTable.empty())
    rotation = repeat ? (*last + 1) % visitTable.size() : *last + 1;
  for (int e = 0; e < 2; e++)
    for (const Track &t : lanes[e].retracks)
      lanes[e].lane->retrack(t, at);
  const Fault f = tour->start(rotatedVisits(), repeat, at);
  if (f != Fault::None && visitsRequested) {
    fault("plan", -1, faultName(f), int32_t(f));
    touring = false;
    visitTable.clear();
    for (LaneCtl &l : lanes) {
      l.program = l.applied = {};
      l.lane->hold(at);
    }
  } else {
    planFailed(-1, f);
    if (visitsRequested)
      newTour();
  }
  visitsRequested = false;
}

bool Stream::Planner::missedHead(const bool (&affected)[2], const uint64_t (&at)[2]) const {
  const double arrives = now() + spliceLeadUs;
  for (int e = 0; e < 2; e++)
    if (affected[e] && lanes[e].snapshot && double(at[e]) < arrives)
      return true;
  return false;
}

void Stream::Planner::cannotMeetLead(double costUs) {
  fault("lead", -1, "planning outlasts the lead and reserve", int32_t(costUs));
  endTour(0);
  spliceLeadUs = s.options_.leadUs;
  starvedTours = 0;
}

void Stream::Planner::starvedTour(int64_t host) {
  if (!touring || !reserve.outlasted() || host - starvedNs < RESTART_FIRST_NS)
    return;
  starvedTours = host - std::max(starvedNs, restartedNs) < RESTART_CLEAN_NS ? starvedTours + 1 : 1;
  starvedNs = host;
  if (starvedTours >= STARVED_TOURS)
    cannotMeetLead(reserve.stallUs());
}

bool Stream::Planner::binds() const {
  return touring && asked() == Replan::Bind && !visitsRequested && !lanes[0].recalibrate &&
         !lanes[1].recalibrate;
}

void Stream::Planner::replan() {
  const int64_t prepareStart = hostNow();
  for (int e = 0; e < 2; e++) {
    LaneCtl &l = lanes[e];
    if (l.asked == Replan::Apply && !touring && l.program.kind == Program::Kind::Scan)
      l.prepared = prepare(e, l.preparedFault);
  }
  warmRecalibrated();
  const double prepareUs = elapsedUs(prepareStart);
  const int64_t stamped = hostNow();
  const double n = s.clock_.toController(stamped);
  const bool recalibrating = lanes[0].recalibrate || lanes[1].recalibrate;
  const bool binding = binds();
  const uint32_t lead =
      spliceLeadUs + uint32_t(binding ? std::max(bindCostUs, trialCostUs)
                                : std::max({recalibrating ? recalibrateCostUs : planCostUs,
                                            trialCostUs, touring ? tourCostUs : 0.0}));
  // A lane resyncing is planned again by its restart; a calibration it
  // takes meanwhile models it from where it stands.
  for (int e = 0; e < 2; e++) {
    LaneCtl &l = lanes[e];
    if (!l.resync || !l.recalibrate)
      continue;
    const Tail tail = l.lane->tail();
    l.lane = std::make_unique<Lane>(config(e));
    l.lane->reset(tail.p, tail.t_us, tail.next_seq);
    l.response.reset();
    l.recalibrate = false;
  }
  bool affected[2] = {!lanes[0].resync && (lanes[0].asked != Replan::None || touring),
                      !lanes[1].resync && (lanes[1].asked != Replan::None || touring)};
  uint64_t at[2] = {0, 0};
  // A queue that would end moving before the splice, or at rest after
  // what is sent now arrives, is drawn on to it first, so the controller
  // never runs past what it holds while the replan lands; the head then
  // follows that packet, a lead later.
  bool drawn = false;
  for (int e = 0; e < 2; e++) {
    LaneCtl &l = lanes[e];
    const uint64_t past = uint64_t(n) + lead + spliceLeadUs + l.lane->config().fit.max_us;
    const Tail &tail = l.lane->tail();
    if (affected[e] && !l.resync && tail.t_us < past &&
        (tail.join.moving() || double(tail.t_us) > n + spliceLeadUs)) {
      l.lane->extend(past);
      enqueue(e, l.lane->take(), false);
      drawn = true;
    }
  }
  if (drawn)
    flush();
  const uint32_t spliceLead = drawn ? lead + spliceLeadUs : lead;
  for (int e = 0; e < 2; e++) {
    if (!affected[e])
      continue;
    LaneCtl &l = lanes[e];
    l.snapshot = std::make_unique<Lane>(*l.lane);
    l.recalibrated = false;
    l.snapshotKey = triggers.nextKey();
    if (l.lane->splice(uint64_t(n), spliceLead, at[e]) != Fault::None) {
      markResync(e, "splice behind playback");
      affected[e] = false;
    }
  }
  // A recalibrated lane's head starts with its brake, at its splice.
  const uint64_t heads[2] = {at[0], at[1]};
  bool recalibrated[2] = {false, false};
  for (int e = 0; e < 2; e++)
    if (affected[e] && lanes[e].recalibrate) {
      recalibrate(e, at[e], lead + spliceLeadUs + lanes[e].lane->config().fit.max_us);
      rebuildTour();
      at[e] = lanes[e].lane->tail().t_us;
      recalibrated[e] = true;
    }
  bool resumed = false, again[2] = {false, false};
  // A binding keeps the tour's timing: one whose head would arrive late is
  // bound again from the tour as it stood.
  std::unique_ptr<Tour> tourBefore;
  if (touring) {
    if (binding) {
      tourBefore = std::make_unique<Tour>(*tour);
      bindTracks(affected, at);
    } else {
      restartTour(std::max(at[0], at[1]));
    }
  } else {
    const bool resuming = resumable && affected[0] && affected[1];
    resumable = false;
    TriggerSchedule::Plan plan = resuming ? triggers.plan() : TriggerSchedule::Plan{};
    if (affected[0] || affected[1])
      triggers.replanned(affected[0] && affected[1] ? std::min(at[0], at[1]) : at[affected[0] ? 0 : 1],
                         visitGen);
    bool refused = false;
    for (int e = 0; e < 2; e++)
      if (affected[e] && lanes[e].asked == Replan::Apply && !apply(e, at[e])) {
        refused = true;
        again[e] = recalibrated[e];
      }
    for (int e = 0; e < 2; e++)
      if (again[e])
        restore(e);
    if (refused && resuming) {
      resumeTour(std::move(plan));
      resumed = true;
    } else {
      bindTracks(affected, at);
    }
  }
  // A tour's head holds past the first plans of its visits, which take
  // longer than a head horizon: what follows it is quick to plan.
  extend(n, std::max(at[0], at[1]) + (touring && !binding ? TOUR_HEAD_US : HEAD_HORIZON_US));
  if (missedHead(affected, heads) && (touring || spliceLeadUs < MAX_LEAD_US)) {
    for (int e = 0; e < 2; e++)
      if (affected[e] && lanes[e].snapshot) {
        restore(e);
        dropPlanned(e);
        lanes[e].snapshot.reset();
      }
    if (tourBefore)
      tour = std::move(tourBefore);
    else
      rebuildTour();
    if (spliceLeadUs >= MAX_LEAD_US)
      return cannotMeetLead(elapsedUs(stamped));
    double &costUs = binding         ? bindCostUs
                     : touring       ? tourCostUs
                     : recalibrating ? recalibrateCostUs
                                     : planCostUs;
    costUs = std::max(elapsedUs(stamped) * 1.5, costUs);
    doubleLead();
    for (auto &l : lanes)
      l.ask(binding ? Replan::Bind : Replan::Apply);
    return;
  }
  for (int e = 0; e < 2; e++) {
    LaneCtl &l = lanes[e];
    l.asked = resumed || again[e] ? Replan::Apply : Replan::None;
    l.retracks.clear();
    l.prepared.reset();
    if (affected[e])
      enqueue(e, l.lane->take(), true);
  }
  flush();
  trialCostUs = 0;
  const double cost = elapsedUs(stamped);
  if (recalibrating)
    recalibrateCostUs = std::max(cost * 1.5, recalibrateCostUs * 0.75);
  else if (binding)
    bindCostUs = std::max(cost * 1.5, bindCostUs * 0.99);
  else
    planCostUs = std::max(cost, planCostUs * 0.75);
  if (touring && !binding)
    tourCostUs = std::max(cost * 1.5, tourCostUs);
  if (touring) {
    // A tour's first plans of its visits follow the head: what the lead
    // must cover runs until the refill passes the head by a horizon.
    headStamp = stamped;
    headEndUs = std::max(at[0], at[1]) + TOUR_HEAD_US + HEAD_HORIZON_US;
  }
  planning.count++;
  planning.lastUs = cost;
  planning.maxUs = std::max(planning.maxUs, cost);
  planningSumUs += cost;
  planning.meanUs = planningSumUs / double(planning.count);
  planning.prepareMaxUs = std::max(planning.prepareMaxUs, prepareUs);
  planning.leadUs = spliceLeadUs + planCostUs;
  count(&Metrics::replans);
  refill(n);
  if (binding)
    bindAtNs = prepareStart + int64_t(double(hostNow() - prepareStart) / BIND_SHARE);
}

void Stream::Planner::doubleLead() {
  spliceLeadUs = std::min(spliceLeadUs * 2, MAX_LEAD_US);
  count(&Metrics::lateRetries);
}

void Stream::Planner::planFailed(int e, Fault f) {
  if (f == Fault::None)
    return;
  fault("plan", e, faultName(f), int32_t(f));
  const int64_t host = hostNow();
  for (int k = 0; k < 2; k++)
    if (e < 0 || k == e) {
      LaneCtl &l = lanes[k];
      l.faulted = true;
      l.retryAtNs = host + l.backoffNs;
      l.backoffNs = std::min(l.backoffNs * 2, RETRY_MAX_NS);
    }
}

void Stream::Planner::retryFaulted(int64_t host) {
  for (LaneCtl &l : lanes) {
    if (l.faulted && host >= l.retryAtNs) {
      l.faulted = false;
      l.retriedAtNs = host;
      l.ask(Replan::Apply);
    } else if (!l.faulted && l.backoffNs > RETRY_FIRST_NS &&
               host - l.retriedAtNs > RETRY_CLEAN_NS) {
      l.backoffNs = RETRY_FIRST_NS;
    }
  }
}

void Stream::Planner::clearFault(LaneCtl &l) {
  l.faulted = false;
  l.backoffNs = RETRY_FIRST_NS;
}

} // namespace Motion
