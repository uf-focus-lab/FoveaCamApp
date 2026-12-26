// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include "MotionPlanner.h"

namespace Motion {

Target Stream::resolve(const Aim &aim, const std::map<uint32_t, TrackInput> &tracks) const {
  if (!aim.track)
    return aim.target;
  const auto it = tracks.find(*aim.track);
  return it == tracks.end() ? unsampled(*aim.track) : Target::tracked(trackFrom(*aim.track, it->second, clock_));
}

std::map<uint32_t, TrackInput> Stream::tracks() const {
  std::scoped_lock lk(configMtx_);
  return tracks_;
}

Fault scanTiming(const Lane &lane, const Reference &ref, const Shape &asked, uint32_t leadUs,
                 bool fastest, SweepRule rule, ScanTiming &t) {
  const Shape &shape = ref.shape;
  t = {};
  t.periodUs = shape.period();
  t.fastest = fastest;
  t.reach = asked.size() > 0 ? shape.size() / asked.size() : 1;
  if (shape.kind == Shape::Kind::Raster) {
    const Raster &r = shape.raster;
    t.rows = r.rows;
    t.rowUs = r.row_us;
    t.turnUs = r.rows > 1 ? r.blank_us : 0;
    t.backUs = r.blank_us + r.flyback_us;
  }
  if (const Fault f = lane.sweeps(ref, t.sweeps, leadUs, rule.toleranceD, rule.leastUs, &t.residual);
      f != Fault::None)
    return f;
  double valid = 0;
  for (const Shape::Sweep &w : t.sweeps)
    valid += w.length_us;
  t.validFraction = t.periodUs ? valid / t.periodUs : 0;
  return Fault::None;
}

// What is drawn at a track holds while the track stays about there.
constexpr double TRACK_CELL_RAD = 0.01;

std::vector<double> scanKey(int e, uint64_t generation, Profile profile,
                                           const Reference &ref, std::optional<uint32_t> period,
                                           SweepRule rule, double quality, bool scanTurns) {
  const Target &t = ref.target;
  std::vector<double> k{double(e), double(generation), double(profile), period ? double(*period) : -1,
                        rule.toleranceD, double(rule.leastUs), quality, double(scanTurns), double(t.kind)};
  if (t.kind == Target::Kind::Track)
    k.insert(k.end(), {std::round(t.track.direction.x / TRACK_CELL_RAD),
                       std::round(t.track.direction.y / TRACK_CELL_RAD), t.track.distance_mm});
  else if (t.kind != Target::Kind::Volts && t.kind != Target::Kind::Code)
    k.insert(k.end(), {t.value.x, t.value.y, t.distance_mm});
  ref.shape.appendKey(k);
  return k;
}

// What the turns of a still raster belong to, whatever its centre, size and
// axis.
std::optional<std::vector<double>> turnsKey(int e, uint64_t generation, Profile profile,
                                            const Reference &ref, std::optional<uint32_t> period) {
  if (!period || !*period || ref.shape.kind != Shape::Kind::Raster || ref.target.kind == Target::Kind::Track)
    return std::nullopt;
  const Raster &r = ref.shape.raster;
  return std::vector<double>{double(e), double(generation), double(profile), double(*period),
                             double(r.rows), double(r.bidirectional)};
}

// Memo entries kept before the memo starts over.
constexpr size_t SCAN_MEMOS = 256;

std::optional<Refusal> Stream::check(Find find, int e, Reference ref, std::optional<uint32_t> fastest,
                                     std::optional<Program::Prepared> &prepared, double quality,
                                     bool scanTurns, bool keepTurns) const {
  CalibrationInput calibration;
  Profile profile;
  {
    std::scoped_lock lk(configMtx_);
    calibration = calibration_;
    profile = profile_;
  }
  Lane lane(laneConfig(calibration, profile, e, quality, scanTurns));
  const int64_t host = hostNow();
  const uint64_t t0 = clock_.valid() ? uint64_t(std::max(0.0, clock_.toController(host))) : 0;
  // From where the lane is commanded now, through the transfer and a period.
  Point16 from{};
  if (const std::optional<PoseAt> pose = poseAt(host); pose && pose->eyes[e].valid)
    from = {int16_t(std::lround(pose->eyes[e].d.x)), int16_t(std::lround(pose->eyes[e].d.y))};
  lane.reset(from, t0, 0);
  // What the lane draws of `ref`, found once per key.
  const auto closest = [&]() -> std::optional<Fault> {
    const auto key = scanKey(e, calibration.generation, profile, ref, fastest, {}, quality, scanTurns);
    {
      std::scoped_lock lk(scansMtx_);
      if (const auto it = scans_.find(key); it != scans_.end() && (it->second.shape || it->second.fault != Fault::None)) {
        Reference found = ref;
        if (it->second.shape)
          found.shape = *it->second.shape;
        if (ref.target.kind != Target::Kind::Track ||
            (it->second.shape && lane.drawable(found) == Fault::None)) {
          ref.shape = found.shape;
          return it->second.fault;
        }
      }
    }
    const auto turns = turnsKey(e, calibration.generation, profile, ref, fastest);
    if (turns && keepTurns) {
      std::optional<Shape> found;
      {
        std::scoped_lock lk(scansMtx_);
        if (const auto it = turns_.find(*turns); it != turns_.end())
          found = it->second;
      }
      if (found) {
        Reference kept = ref;
        kept.shape = *found;
        kept.shape.raster.amp_x_rad = ref.shape.raster.amp_x_rad;
        kept.shape.raster.amp_y_rad = ref.shape.raster.amp_y_rad;
        kept.shape.raster.axis_rad = ref.shape.raster.axis_rad;
        if (lane.drawable(kept) == Fault::None) {
          ref.shape = kept.shape;
          return Fault::None;
        }
      }
    }
    if (find == Find::Known)
      return std::nullopt;
    const Fault f = lane.closest(ref, fastest);
    if (turns && f == Fault::None) {
      std::scoped_lock lk(scansMtx_);
      turns_.insert_or_assign(*turns, ref.shape);
    }
    std::scoped_lock lk(scansMtx_);
    if (scans_.size() >= SCAN_MEMOS)
      scans_.clear();
    ScanMemo &memo = scans_[key];
    memo.fault = f;
    if (f == Fault::None)
      memo.shape = ref.shape;
    return f;
  };
  if (ref.shape.invalid())
    return Refusal{Fault::Shape, e};
  const std::optional<Fault> drawn = closest();
  if (!drawn)
    return std::nullopt;
  if (*drawn != Fault::None)
    return Refusal{*drawn, e};
  prepared = Program::Prepared{calibration.generation, profile, ref.shape};
  const int64_t drawStart = hostNow();
  if (const Fault f = lane.follow(ref, t0); f != Fault::None)
    return Refusal{f, e};
  const uint64_t landed = std::max<uint64_t>(lane.landing(double(t0) + 1), t0);
  if (const Fault f = lane.extend(landed + std::min<uint64_t>(ref.shape.period(), CHECK_SPAN_US) +
                                  HEAD_HORIZON_US);
      f != Fault::None)
    return Refusal{f, e};
  prepared->drawUs = double(hostNow() - drawStart) / 1000.0;
  return Refusal{};
}

std::optional<Fault> Stream::timed(Find find, int e, const Reference &ref, const Shape &asked, bool fastest,
                                   SweepRule rule, double quality, bool scanTurns, Program::Timed &out) const {
  CalibrationInput calibration;
  Profile profile;
  {
    std::scoped_lock lk(configMtx_);
    calibration = calibration_;
    profile = profile_;
  }
  auto key = scanKey(e, calibration.generation, profile, ref, std::nullopt, rule, quality, scanTurns);
  key.push_back(asked.size());
  {
    std::scoped_lock lk(scansMtx_);
    if (const auto it = scans_.find(key); it != scans_.end() && it->second.timing) {
      out = {calibration.generation, profile, *it->second.timing};
      out.timing.fastest = fastest;
      return Fault::None;
    }
  }
  if (find == Find::Known)
    return std::nullopt;
  const Lane lane(laneConfig(calibration, profile, e, quality, scanTurns));
  out = {calibration.generation, profile, {}};
  if (const Fault f = scanTiming(lane, ref, asked, leadOf(calibration, profile), fastest, rule,
                                 out.timing);
      f != Fault::None)
    return f;
  std::scoped_lock lk(scansMtx_);
  if (scans_.size() >= SCAN_MEMOS)
    scans_.clear();
  scans_[key].timing = out.timing;
  return Fault::None;
}

Fault Stream::reach(int e, const Target &target) const {
  CalibrationInput calibration;
  Profile profile;
  {
    std::scoped_lock lk(configMtx_);
    calibration = calibration_;
    profile = profile_;
  }
  return Lane(laneConfig(calibration, profile, e)).leavesRange({target}) ? Fault::Range
                                                                         : Fault::None;
}

std::optional<Refusal> Stream::draw(Find find, const Claim &claim, Program (&programs)[2]) const {
  for (int e = 0; e < 2; e++) {
    Program &p = programs[e];
    if (!(claim.eyes & (1 << e)) || p.kind != Program::Kind::Scan)
      continue;
    const Reference ref{resolve(p.aim, claim.tracks), p.shape, anchorFrom(p.phaseAnchorNs, clock_)};
    if (const auto r = check(find, e, ref, p.fastestPeriodUs, p.prepared, 1, true, p.keepTurns);
        !r || r->fault != Fault::None)
      return r;
    Program::Timed t;
    const auto f = timed(find, e, {ref.target, p.prepared->shape, ref.phase_anchor_us}, p.shape,
                         p.fastestPeriodUs.has_value(), {p.sweepToleranceD}, 1, true, t);
    if (!f)
      return std::nullopt;
    if (*f != Fault::None)
      return Refusal{*f, e};
    p.timed = t;
  }
  return Refusal{};
}

std::optional<Refusal> Stream::draw(Find find, const Claim &claim, std::vector<VisitRequest> &list, double quality) const {
  for (size_t i = 0; i < list.size(); i++)
    for (int e = 0; e < 2; e++) {
      VisitRequest &v = list[i];
      if (!(v.eyes & (1 << e)))
        continue;
      const Reference ref{resolve(v.aim, claim.tracks), v.shape, anchorFrom(v.phaseAnchorNs, clock_)};
      if (v.shape.kind == Shape::Kind::None) {
        if (const Fault f = reach(e, ref.target); f != Fault::None)
          return Refusal{f, e, int32_t(i)};
        continue;
      }
      std::optional<Program::Prepared> prepared;
      if (auto r = check(find, e, ref, v.turns(), prepared, quality, false); !r || r->fault != Fault::None) {
        if (r)
          r->index = int32_t(i);
        return r;
      }
      Program::Timed t;
      const auto f = timed(find, e, {ref.target, prepared->shape, ref.phase_anchor_us}, v.shape, v.fastest,
                           v.sweepRule(), quality, false, t);
      if (!f)
        return std::nullopt;
      if (*f != Fault::None)
        return Refusal{*f, e, int32_t(i)};
      v.drawn[e] = VisitRequest::Drawn{t.generation, t.profile, prepared->shape, t.timing};
    }
  return Refusal{};
}

// ---- Requests -------------------------------------------------------------------

Stream::Claim Stream::claim(uint8_t eyes) {
  auto seen = tracks();
  std::scoped_lock lk(claimMtx_);
  for (int e = 0; e < 2; e++)
    if (eyes & (1 << e))
      claims_[e]++;
  return {eyes, claims_, std::move(seen)};
}

Stream::Claim Stream::joining(uint8_t eyes) const {
  std::scoped_lock lk(claimMtx_);
  return {eyes, claims_, {}};
}

uint8_t Stream::current(const Claim &c) const {
  uint8_t eyes = 0;
  for (int e = 0; e < 2; e++)
    if ((c.eyes & (1 << e)) && claims_[e] == c.of[e])
      eyes |= uint8_t(1 << e);
  return eyes;
}

std::pair<uint64_t, Profile> Stream::configured() const {
  std::scoped_lock lk(configMtx_);
  return {calibration_.generation, profile_};
}

std::optional<Refusal> Stream::request(const Claim &claim, uint8_t together, const std::function<std::optional<Refusal>()> &draw,
                                       const std::function<void(uint8_t)> &accept) {
  constexpr Refusal superseded{Fault::None, -1, -1, true};
  const auto eyesLeft = [&]() -> uint8_t {
    const uint8_t eyes = current(claim);
    return (eyes & together) == together ? eyes : 0;
  };
  for (;;) {
    {
      std::scoped_lock lk(claimMtx_);
      if (!eyesLeft())
        return superseded;
    }
    const auto drawnFor = configured();
    const std::optional<Refusal> found = draw();
    if (!found)
      return std::nullopt;
    std::scoped_lock lk(claimMtx_);
    const uint8_t eyes = eyesLeft();
    if (!eyes)
      return superseded;
    if (configured() != drawnFor)
      continue;
    if (found->fault == Fault::None)
      accept(eyes);
    return found;
  }
}

int64_t Stream::carried(const Program &p, int64_t nowNs) const {
  if (!p.phaseAnchorNs || !p.carry->fromUs || !clock_.valid())
    return p.phaseAnchorNs;
  const double at = clock_.toController(nowNs);
  std::scoped_lock lk(scanTimesMtx_);
  const ScanTimes times = scanTimes_.value_or(ScanTimes{nowNs, at});
  const double from = p.carry->fromUs;
  const double since = at - times.toController(p.phaseAnchorNs);
  const double into = since - std::floor(since / from) * from;
  return times.toHost(at - into * p.carry->toUs / from);
}

std::optional<Refusal> Stream::scan(const Claim &claim, Program (&programs)[2], Find find) {
  return request(
      claim, 0, [&] { return draw(find, claim, programs); },
      [&](uint8_t eyes) {
        const int64_t nowNs = hostNow();
        for (Program &p : programs)
          if (p.carry) {
            p.phaseAnchorNs = carried(p, nowNs);
            p.carry.reset();
          }
        post([eyes, of = claim.of, copy = std::array<Program, 2>{programs[0], programs[1]}](Planner &p) {
          const Program both[2] = {copy[0], copy[1]};
          if (const uint8_t moving = p.unhalted(eyes, of))
            p.setPrograms(moving, both);
        });
      });
}

std::optional<Refusal> Stream::visits(const Claim &claim, std::vector<VisitRequest> &list, bool repeat,
                                      Jumps jumps, Find find) {
  jumps.quality = std::clamp(jumps.quality, 0.0, 1.0);
  return request(
      claim, claim.eyes, [&] { return draw(find, claim, list, jumps.quality); },
      [&](uint8_t) {
        post([list, repeat, jumps, of = claim.of](Planner &p) mutable {
          if (p.unhalted(LEFT | RIGHT, of) == (LEFT | RIGHT))
            p.setVisits(std::move(list), repeat, jumps);
        });
      });
}

Refusal Stream::scan(uint8_t eyes, Program (&programs)[2]) {
  return *scan(claim(eyes), programs, Find::Search);
}

Refusal Stream::visits(std::vector<VisitRequest> list, bool repeat, Jumps jumps) {
  return *visits(claim(LEFT | RIGHT), list, repeat, jumps, Find::Search);
}

Refusal Stream::prepareScan(uint8_t eyes, Program (&programs)[2]) const {
  return *draw(Find::Search, {eyes, {}, tracks()}, programs);
}

Refusal Stream::prepareVisits(std::vector<VisitRequest> &list, double quality) const {
  return *draw(Find::Search, {LEFT | RIGHT, {}, tracks()}, list, quality);
}

} // namespace Motion
