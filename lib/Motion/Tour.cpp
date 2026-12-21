// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include "Tour.h"
#include <algorithm>
#include <cmath>

namespace Motion {

namespace {

uint8_t camerasOf(const Visit &v) {
  if (v.cameras)
    return v.cameras;
  return (v.eyes & LEFT ? CAMERA_BIT_L : 0) | (v.eyes & RIGHT ? CAMERA_BIT_R : 0);
}

constexpr uint32_t TICK_US = Protocol::Limits::TICK_US;
// Rounds of a tour between two predictions of its visits' distortion: each
// simulates the spread's mirrors through the window, a replan's worth of
// work.
constexpr size_t STRAY_ROUNDS = 8;
// Plant memory the judge replays before a tour starts.
constexpr uint64_t WARM_US = 60'000;
// Longest a held visit waits for the judged mirror after landing.
constexpr uint64_t SETTLE_CAP_US = 500'000;

bool held(const Reference &r) {
  return (r.shape.kind == Shape::Kind::None || r.target.kind == Target::Kind::Code) &&
         r.target.kind != Target::Kind::Track;
}

// The first code boundary at or after `t`.
uint64_t boundary(uint64_t t, uint64_t anchor, uint32_t period) {
  if (t <= anchor)
    return anchor - (anchor - t) / period * period;
  return anchor + (t - anchor + period - 1) / period * period;
}

} // namespace

Tour::Tour(Lane &left, Lane &right) : left_(left), right_(right) {}

void Tour::setReadout(const PerCamera &readout_us) {
  readout_ = readout_us;
  busy_ = busy();
}

void Tour::occupy(const Exposure &x, PerCamera &busy) const {
  if (x.skipped)
    return;
  for (unsigned c = 0; c < CAMERAS; c++)
    if (x.pulse_us[c])
      busy[c] = std::max(busy[c], x.window.open_us + x.pulse_us[c] + readout_[c]);
}

PerCamera Tour::busy() const {
  PerCamera out = seed_;
  for (const Exposure &x : planned_)
    occupy(x, out);
  return out;
}

Fault Tour::start(std::vector<Visit> visits, bool repeat, uint64_t at) {
  if (visits.size() != visits_.size() ||
      !std::equal(visits.begin(), visits.end(), visits_.begin(),
                  [](const Visit &a, const Visit &b) { return a.id == b.id; }))
    entry_.clear();
  for (const Visit &v : visits) {
    if (v.ref.shape.invalid())
      return Fault::Shape;
    // A raster visit's period is drawn once here, where its target holds.
    if (v.ref.shape.kind == Shape::Kind::Raster && v.ref.target.kind != Target::Kind::Track)
      for (int e = 0; e < 2; e++)
        if (v.eyes & (1 << e))
          if (const Fault f = lane(e).drawable(refOf(v, e, v.ref.phase_anchor_us));
              f != Fault::None)
            return f;
  }
  visits.erase(std::remove_if(visits.begin(), visits.end(),
                              [](const Visit &v) { return !(v.eyes & (LEFT | RIGHT)); }),
               visits.end());
  visits_ = std::move(visits);
  repeat_ = repeat;
  next_ = 0;
  skips_ = 0;
  retry_ = UINT64_MAX;
  floor_ = 0;
  dropped_ = next_id_;
  const uint64_t lag = std::max(trail(0), trail(1));
  // The eyes plan apart: a window planned later may open earlier, and only
  // those opening from `at` on are dropped.
  std::vector<Exposure> kept;
  size_t keptTaken = 0;
  for (size_t i = 0; i < planned_.size(); i++) {
    const Exposure &x = planned_[i];
    if (x.window.open_us >= at + lag) {
      dropped_ = std::min(dropped_, x.id);
      continue;
    }
    keptTaken += i < taken_;
    kept.push_back(x);
  }
  planned_ = std::move(kept);
  taken_ = keptTaken;
  size_t past = 0;
  while (past < planned_.size() && past < taken_ &&
         planned_[past].window.close_us < at)
    occupy(planned_[past++], seed_);
  planned_.erase(planned_.begin(), planned_.begin() + long(past));
  taken_ -= past;
  busy_ = busy();
  for (int e = 0; e < 2; e++) {
    lane(e).unexpose(at);
    free_[e] = std::max(at, lane(e).earliest());
  }
  for (const Exposure &x : planned_)
    for (int e = 0; e < 2; e++)
      if (!x.skipped && (x.eyes & (1 << e)))
        free_[e] = std::max(free_[e], x.window.close_us);
  // What the previous visits planned past that is the new visits' to plan:
  // an eye leaves from where it is once free, never from a transfer of a
  // visit the new list dropped.
  for (int e = 0; e < 2; e++) {
    lane(e).unplan(free_[e]);
    warm(e);
    warmStrays(e);
  }
  return Fault::None;
}

uint64_t Tour::trail(int e) const {
  if (!lane(e).judged())
    return 0;
  const Vec2 lag = lane(e).lag();
  return uint64_t(std::ceil(std::max({0.0, lag.x, lag.y})));
}

void Tour::warm(int e) {
  Judge &j = judge_[e];
  j.on = lane(e).judged();
  if (!j.on)
    return;
  const uint64_t from = free_[e] > WARM_US ? free_[e] - WARM_US : 0;
  const Vec2 rest = lane(e).at(double(from));
  for (int a = 0; a < 2; a++) {
    j.on = j.on && j.axis[a].configure(lane(e).config().nominal[a], float(TICK_US));
    j.axis[a].reset(float(a ? rest.y : rest.x));
  }
  j.t_us = from;
  advance(e, free_[e]);
}

bool Tour::strayRound() const {
  return visits_.empty() || (next_ - 1) / visits_.size() % STRAY_ROUNDS == 0;
}

void Tour::warmStrays(int e) {
  std::vector<Stray> &out = strays_[e];
  out.clear();
  const Lane &l = lane(e);
  if (!l.modelled())
    return;
  const uint64_t from = free_[e] > WARM_US ? free_[e] - WARM_US : 0;
  const Vec2 rest = lane(e).at(double(from));
  double modelled[2][Mirror::MAX_ORDER + 1];
  for (int a = 0; a < 2; a++)
    Mirror::inverse(Mirror::inDrive(l.config().plant[a]), modelled[a]);
  for (const auto &corner : l.corners()) {
    // The least damped corners ring the longest.
    if (corner[0].q < Mirror::inDrive(l.config().plant[0]).q &&
        corner[1].q < Mirror::inDrive(l.config().plant[1]).q)
      continue;
    Stray s;
    s.judge.on = true;
    for (int a = 0; a < 2; a++) {
      s.judge.on = s.judge.on && s.judge.axis[a].configure(Mirror::stepped(corner[size_t(a)], float(TICK_US)),
                                                           float(TICK_US));
      s.judge.axis[a].reset(float(a ? rest.y : rest.x));
      double own[Mirror::MAX_ORDER + 1];
      Mirror::inverse(corner[size_t(a)], own);
      s.steady[a][0] = modelled[a][1] - own[1];
      s.steady[a][1] = modelled[a][2] - own[2];
    }
    s.judge.t_us = from;
    if (s.judge.on && out.size() < 16)
      out.push_back(s);
  }
  advanceStrays(e, free_[e]);
}

void Tour::advanceStrays(int e, uint64_t until) {
  for (Stray &s : strays_[e])
    for (; s.judge.t_us + TICK_US <= until; s.judge.t_us += TICK_US) {
      const Vec2 c = lane(e).at(double(s.judge.t_us));
      s.judge.axis[0].step(float(c.x));
      s.judge.axis[1].step(float(c.y));
    }
}

double Tour::strays(int e, const Reference &ref, uint64_t leave, uint64_t land, const Window &w) {
  if (strays_[e].empty() || w.close_us <= w.open_us)
    return 0;
  advanceStrays(e, leave);
  Lane trial = lane(e);
  trial.visit(ref, leave, land);
  const EyeModel &model = trial.config().model;
  std::vector<Judge> judges;
  for (const Stray &s : strays_[e])
    judges.push_back(s.judge);
  double worst = 0;
  for (uint64_t t = judges[0].t_us; t < w.close_us; t += TICK_US) {
    const Vec2 c = trial.at(double(t));
    Vec2 y[16];
    for (size_t k = 0; k < judges.size(); k++)
      y[k] = {judges[k].axis[0].step(float(c.x)), judges[k].axis[1].step(float(c.y))};
    const double m = double(t + TICK_US);
    if (m < double(w.open_us))
      continue;
    const Vec2 p = trial.reference(ref, m), before = trial.reference(ref, m - TICK_US),
               after = trial.reference(ref, m + TICK_US);
    const Vec2 rate = (after - before) / (2.0 * TICK_US);
    const Vec2 accel = (after - p * 2.0 + before) / double(TICK_US * TICK_US);
    const Vec2 at = model.angle(p / D_PER_VOLT);
    for (size_t k = 0; k < judges.size(); k++) {
      // Its steady response to the path's rate and acceleration draws the
      // path a little later or larger: a calibration, not a stray.
      const double (&steady)[2][2] = strays_[e][k].steady;
      const Vec2 off = y[k] - p;
      const Vec2 stray{off.x - steady[0][0] * rate.x - steady[0][1] * accel.x,
                       off.y - steady[1][0] * rate.y - steady[1][1] * accel.y};
      worst = std::max(worst, peak(model.angle((p + stray) / D_PER_VOLT) - at));
    }
  }
  return worst;
}

bool Tour::quicker(const Visit &v, const Reference &ref, const uint64_t (&leave)[2],
                   uint64_t from, uint64_t autoLand, uint64_t autoReady, uint64_t lead,
                   uint64_t &land, uint64_t &ready) {
  // The shortest transfer of each eye the caps allow: below the auto one on
  // a modelled lane, which blends no shorter than its resonance asks.
  uint64_t quickest = 0;
  for (int e = 0; e < 2; e++) {
    if (!(v.eyes & (1 << e)) || autoLand <= leave[e])
      continue;
    uint32_t hi = uint32_t(autoLand - leave[e]);
    if (lane(e).modelled()) {
      uint32_t lo = 0;
      while (hi - lo > std::max<uint32_t>(TICK_US, hi / 64)) {
        const uint32_t mid = lo + (hi - lo) / 2;
        (lane(e).transferFits(ref, leave[e], mid, true) ? hi : lo) = mid;
      }
    }
    quickest = std::max(quickest, leave[e] + hi);
  }
  const uint64_t fastest = std::max(quickest, from) + lead;
  uint64_t wanted;
  if (jumps_.manual_us)
    wanted = std::max(from + jumps_.manual_us, fastest);
  else if (autoReady > fastest)
    wanted = fastest + uint64_t(std::llround(jumps_.quality * double(autoReady - fastest)));
  else
    wanted = autoReady;
  if (wanted >= autoReady) {
    land = autoLand;
    ready = wanted;
    return false;
  }
  land = std::max(quickest, wanted - lead);
  // Every eye lands then: a longer transfer than an eye's quickest must fit
  // too.
  for (uint64_t step = TICK_US;; step *= 2) {
    bool fits = true;
    for (int e = 0; e < 2; e++)
      if ((v.eyes & (1 << e)) && land > leave[e] &&
          land - leave[e] < lane(e).config().max_transfer_us &&
          !lane(e).transferFits(ref, leave[e], uint32_t(land - leave[e]), true))
        fits = false;
    if (fits || land >= autoLand)
      break;
    land = std::min(autoLand, land + step);
  }
  ready = std::max(wanted, land + lead);
  return true;
}

void Tour::advance(int e, uint64_t until) {
  Judge &j = judge_[e];
  if (!j.on)
    return;
  for (; j.t_us + TICK_US <= until; j.t_us += TICK_US) {
    const Vec2 c = lane(e).at(double(j.t_us));
    j.axis[0].step(float(c.x));
    j.axis[1].step(float(c.y));
  }
}

uint64_t Tour::settled(int e, const Visit &v, uint64_t leave, uint64_t land, uint64_t from,
                       uint32_t dwell) {
  Lane trial = lane(e);
  trial.visit(v.ref, leave, land);
  const Vec2 target = trial.reference(v.ref, double(land));
  const double tolerance = trial.config().tolerance.held_d;
  Judge j = judge_[e];
  uint64_t quiet = from;
  for (uint64_t t = j.t_us; t < land + SETTLE_CAP_US; t += TICK_US) {
    if (t >= quiet + dwell)
      return quiet;
    const Vec2 c = trial.at(double(t));
    const Vec2 y{j.axis[0].step(float(c.x)), j.axis[1].step(float(c.y))};
    if (peak(y - target) > tolerance)
      quiet = std::max(quiet, t + TICK_US + 1);
  }
  return quiet;
}

Reference Tour::refOf(const Visit &v, int e, uint64_t anchor) {
  Reference r = v.ref;
  if (v.shape[e].kind != Shape::Kind::None)
    r.shape = v.shape[e];
  r.phase_anchor_us = anchor;
  return r;
}

uint64_t Tour::rowLanding(const Visit &v, int e, uint64_t leave) {
  const uint32_t P = refOf(v, e, 0).shape.period();
  if (!v.free_phase) {
    const Reference r = refOf(v, e, v.ref.phase_anchor_us);
    const uint64_t T = lane(e).transferTo(r, leave, false);
    const uint64_t a = r.phase_anchor_us;
    return leave + T <= a ? a - (a - leave - T) / P * P
                          : a + (leave + T - a + P - 1) / P * P;
  }
  // The transfer onto a row starting where it lands.
  uint64_t a = leave;
  for (uint64_t step = 0;; step = std::max<uint64_t>(2 * step, 250)) {
    const uint64_t T = lane(e).transferTo(refOf(v, e, a), leave, false);
    if (leave + T <= a || T >= lane(e).config().max_transfer_us)
      return std::max(a, leave + T);
    a = leave + T + step;
  }
}

int64_t Tour::rowOpen(const Visit &v, int e, uint32_t dwell) {
  const Shape::Sweep &w = v.sweep[e];
  if (dwell <= w.length_us)
    return w.start_us;
  const std::vector<Shape::Sweep> rows = refOf(v, e, 0).shape.sweeps();
  const Shape::Sweep row = rows.empty() ? Shape::Sweep{0, 0} : rows[0];
  const int64_t last = row.start_us + int64_t(row.length_us) - int64_t(dwell);
  return std::max<int64_t>(row.start_us, std::min<int64_t>(last, w.start_us + int64_t(w.length_us / 2) - int64_t(dwell / 2)));
}

bool Tour::planRow(const Visit &v) {
  uint64_t leave[2] = {}, anchor = 0;
  for (int e = 0; e < 2; e++) {
    if (!(v.eyes & (1 << e)))
      continue;
    leave[e] = lane(e).onLine(std::max(free_[e], lane(e).earliest()));
    anchor = std::max(anchor, rowLanding(v, e, leave[e]));
  }
  Exposure x{next_id_++, v.id, v.eyes, {}, camerasOf(v)};
  uint32_t dwell = v.dwell_us;
  for (unsigned c = 0; c < CAMERAS; c++)
    if (x.cameras & (1u << c))
      dwell = std::max(dwell, v.pulse_us[c]);
  // The window from the period start, in mirror time: on every eye's sweep,
  // or centred on it inside the row when the sweep is shorter, and after
  // the settling.
  int64_t offset = v.settle_us;
  for (int e = 0; e < 2; e++)
    if (v.eyes & (1 << e))
      offset = std::max(offset, int64_t(trail(e)) + rowOpen(v, e, dwell));
  offset = std::max<int64_t>(offset, 0);
  uint64_t ready = std::max(anchor + uint64_t(offset), floor_);
  for (unsigned c = 0; c < CAMERAS; c++)
    if ((x.cameras & (1u << c)) && dwell) {
      x.pulse_us[c] = v.pulse_us[c] ? v.pulse_us[c] : dwell;
      ready = std::max(ready, busy_[c]);
    }
  uint64_t open =
      v.code_period_us ? boundary(ready, v.code_anchor_us, v.code_period_us) : ready;
  if (v.free_phase) {
    anchor = open - uint64_t(offset);
    // The window may land the row later than the transfer found: the
    // transfer to where it lands must fit too.
    for (uint64_t step = 250; !landsWithin(v, leave, anchor); step *= 2) {
      open = anchor + uint64_t(offset) + step;
      if (v.code_period_us)
        open = boundary(open, v.code_anchor_us, v.code_period_us);
      anchor = open - uint64_t(offset);
    }
  } else {
    const uint32_t P = refOf(v, 0, 0).shape.period();
    while (anchor + uint64_t(offset) + P <= open)
      anchor += P;
  }
  x.window = {open, open + dwell};
  x.phase_anchor_us = anchor;
  uint64_t from = 0;
  for (int e = 0; e < 2; e++)
    if (v.eyes & (1 << e))
      from = std::max(from, leave[e]);
  x.jump_us = uint32_t(std::min<uint64_t>(open - std::min(open, from), UINT32_MAX));
  if (v.deadline_us != NO_DEADLINE && open - ready > v.deadline_us) {
    x.skipped = true;
    planned_.push_back(x);
    retry_ = std::min(retry_, open - v.deadline_us);
    return false;
  }
  if (strayRound())
    for (int e = 0; e < 2; e++)
      if (v.eyes & (1 << e))
        x.stray_rad = std::max(x.stray_rad, strays(e, refOf(v, e, anchor), leave[e], anchor, x.window));
  for (int e = 0; e < 2; e++) {
    if (!(v.eyes & (1 << e)))
      continue;
    lane(e).visit(refOf(v, e, anchor), leave[e], anchor);
    lane(e).expose({open - std::min(open, trail(e)), x.window.close_us});
    free_[e] = x.window.close_us;
  }
  occupy(x, busy_);
  planned_.push_back(x);
  return true;
}

bool Tour::landsWithin(const Visit &v, const uint64_t (&leave)[2], uint64_t anchor) {
  for (int e = 0; e < 2; e++)
    if ((v.eyes & (1 << e)) && anchor > leave[e] &&
        anchor - leave[e] < lane(e).config().max_transfer_us &&
        !lane(e).transferFits(refOf(v, e, anchor), leave[e], uint32_t(anchor - leave[e])))
      return false;
  return true;
}

namespace {
// Entry phases a free-phase periodic visit tries.
constexpr unsigned FREE_PHASES = 8;
} // namespace

bool Tour::plan(const Visit &v) {
  if (v.ref.shape.kind == Shape::Kind::Raster && v.ref.target.kind != Target::Kind::Code)
    return planRow(v);
  uint64_t leave[2] = {};
  for (int e = 0; e < 2; e++)
    if (v.eyes & (1 << e))
      leave[e] = lane(e).landed(free_[e]);
  // The landing on `ref`, or none (0) when it is no sooner than `before`.
  const auto landing = [&](const Reference &ref, uint64_t before = 0) {
    uint64_t land = 0;
    for (int e = 0; e < 2; e++)
      if (v.eyes & (1 << e)) {
        if (!before) {
          land = std::max(land, leave[e] + lane(e).transferTo(ref, leave[e]));
          continue;
        }
        if (before <= leave[e])
          return uint64_t(0);
        const uint32_t T = lane(e).transferBelow(ref, leave[e], uint32_t(before - leave[e]));
        if (!T)
          return uint64_t(0);
        land = std::max(land, leave[e] + T);
      }
    return land;
  };
  // A periodic shape entered at a free phase lands where the transfer onto
  // it is shortest: its anchor is searched over the period.
  Reference ref = v.ref;
  uint64_t land = landing(ref);
  const uint32_t period = ref.shape.kind == Shape::Kind::None ? 0 : ref.shape.period();
  if (v.free_phase && period && search_) {
    // Phases are counted from the shape the lane leaves, so a repeating
    // tour meets the same entry again.
    const int e = v.eyes & 1 ? 0 : 1;
    const Reference &left = lane(e).following(leave[e]);
    const uint64_t from = left.shape.kind == Shape::Kind::None ? leave[e] : left.phase_anchor_us;
    const auto entered = [&](unsigned k) {
      Reference r = v.ref;
      r.phase_anchor_us = from + uint64_t(period) * k / FREE_PHASES;
      return r;
    };
    // The first plan of a visit tries opposite phases; later ones the
    // phase found and its neighbours, which walk to the shortest entry as
    // the tour repeats.
    const auto known = entry_.find(v.id);
    const unsigned found = known != entry_.end() ? known->second : 0;
    unsigned best = found;
    ref = entered(best);
    land = landing(ref);
    for (unsigned k = 1; k < FREE_PHASES; k++) {
      if (known != entry_.end() ? k != 1 && k != FREE_PHASES - 1 : k != FREE_PHASES / 2)
        continue;
      const unsigned phase = (found + k) % FREE_PHASES;
      const Reference r = entered(phase);
      if (const uint64_t l = landing(r, land); l && l < land)
        ref = r, land = l, best = phase;
    }
    entry_[v.id] = best;
  }
  // Every eye lands then: a longer transfer than an eye's own must fit too.
  for (uint64_t step = 250;; step *= 2) {
    bool fits = true;
    for (int e = 0; e < 2; e++)
      if ((v.eyes & (1 << e)) && land > leave[e] &&
          land - leave[e] < lane(e).config().max_transfer_us &&
          !lane(e).transferFits(ref, leave[e], uint32_t(land - leave[e])))
        fits = false;
    if (fits)
      break;
    land += step;
  }
  Exposure x{next_id_++, v.id, v.eyes, {}, camerasOf(v)};
  x.phase_anchor_us = ref.phase_anchor_us;
  uint32_t dwell = v.dwell_us;
  for (unsigned c = 0; c < CAMERAS; c++)
    if (x.cameras & (1u << c))
      dwell = std::max(dwell, v.pulse_us[c]);
  uint64_t lead = 0, from = 0;
  for (int e = 0; e < 2; e++)
    if (v.eyes & (1 << e)) {
      from = std::max(from, leave[e]);
      if (!held(v.ref))
        lead = std::max(lead, trail(e));
    }
  uint64_t ready = land + v.settle_us + lead;
  if (held(v.ref))
    for (int e = 0; e < 2; e++)
      if ((v.eyes & (1 << e)) && judge_[e].on) {
        advance(e, leave[e]);
        ready = std::max(ready, settled(e, v, leave[e], land, ready, dwell));
      }
  if (jumps_.manual_us || jumps_.quality < 1)
    quicker(v, ref, leave, from, land, ready, lead, land, ready);
  ready = std::max(ready, floor_);
  for (unsigned c = 0; c < CAMERAS; c++)
    if ((x.cameras & (1u << c)) && dwell) {
      x.pulse_us[c] = v.pulse_us[c] ? v.pulse_us[c] : dwell;
      ready = std::max(ready, busy_[c]);
    }
  const uint64_t open =
      v.code_period_us ? boundary(ready, v.code_anchor_us, v.code_period_us) : ready;
  x.window = {open, open + dwell};
  x.jump_us = uint32_t(std::min<uint64_t>(open - std::min(open, from), UINT32_MAX));
  if (v.deadline_us != NO_DEADLINE && open - ready > v.deadline_us) {
    x.skipped = true;
    planned_.push_back(x);
    retry_ = std::min(retry_, open - v.deadline_us);
    return false;
  }
  if (strayRound())
    for (int e = 0; e < 2; e++)
      if (v.eyes & (1 << e))
        x.stray_rad = std::max(x.stray_rad, strays(e, ref, leave[e], land, x.window));
  for (int e = 0; e < 2; e++) {
    if (!(v.eyes & (1 << e)))
      continue;
    lane(e).visit(ref, leave[e], land);
    lane(e).expose({open - std::min(open, trail(e)), x.window.close_us});
    free_[e] = x.window.close_us;
  }
  occupy(x, busy_);
  planned_.push_back(x);
  return true;
}

Fault Tour::extend(uint64_t until) {
  // A visit is planned before its lanes are drawn past its leaving: they
  // stop up to a segment past `until`, and plan from their lead after it.
  uint64_t ahead = 0;
  for (int e = 0; e < 2; e++)
    ahead = std::max<uint64_t>(ahead, lane(e).config().fit.max_us + lane(e).earliest() -
                                          lane(e).tail().t_us);
  while (!visits_.empty() && (repeat_ || next_ < visits_.size())) {
    const Visit &v = visits_[next_ % visits_.size()];
    uint64_t leave = UINT64_MAX;
    for (int e = 0; e < 2; e++)
      if (v.eyes & (1 << e))
        leave = std::min(leave, std::max(free_[e], lane(e).earliest()));
    if (leave > until + ahead)
      break;
    next_++;
    if (plan(v)) {
      skips_ = 0;
      retry_ = UINT64_MAX;
    } else if (++skips_ >= visits_.size()) {
      // A whole round missed its deadlines: the next round is ready no
      // earlier than the first of them could have kept its own.
      floor_ = retry_;
      skips_ = 0;
      retry_ = UINT64_MAX;
    }
  }
  const Fault l = left_.extend(until), r = right_.extend(until);
  return l != Fault::None ? l : r;
}

std::vector<Exposure> Tour::take() {
  std::vector<Exposure> out(planned_.begin() + long(taken_), planned_.end());
  taken_ = planned_.size();
  return out;
}

} // namespace Motion
