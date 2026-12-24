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
// No predicted distortion is farther than this, rad.
constexpr double MAX_STRAY_RAD = 1;
// Plant memory a judge replays before it starts.
constexpr uint64_t WARM_US = 60'000;
// A camera opens again no sooner than one controller tick after its
// release, whatever its readout: a trigger opening on the release edge may
// fail Late on the controller.
constexpr uint64_t RELEASE_EDGE_US = TICK_US;
// Longest a held visit waits for the judged mirror after landing.
constexpr uint64_t SETTLE_CAP_US = 500'000;

bool held(const Reference &r) {
  return (r.shape.kind == Shape::Kind::None || r.target.kind == Target::Kind::Code) &&
         r.target.kind != Target::Kind::Track;
}

// The eyes, 0 (left) and 1 (right), of an eye mask.
struct Eyes {
  uint8_t mask;
  struct It {
    uint8_t mask;
    int e;
    int operator*() const { return e; }
    It &operator++() {
      while (++e < 2 && !(mask & (1 << e))) {
      }
      return *this;
    }
    bool operator!=(const It &o) const { return e != o.e; }
  };
  It begin() const { return ++It{mask, -1}; }
  It end() const { return {mask, 2}; }
};
Eyes eyes(uint8_t mask) { return {mask}; }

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
      busy[c] = std::max(busy[c], x.window.open_us + x.pulse_us[c] + std::max(readout_[c], RELEASE_EDGE_US));
}

PerCamera Tour::busy() const {
  PerCamera out = seed_;
  for (const Exposure &x : planned_)
    occupy(x, out);
  return out;
}

void Tour::adopt(std::vector<Visit> visits) {
  if (visits.size() != visits_.size() ||
      !std::equal(visits.begin(), visits.end(), visits_.begin(),
                  [](const Visit &a, const Visit &b) { return a.id == b.id; }))
    entry_.clear();
  visits.erase(std::remove_if(visits.begin(), visits.end(),
                              [](const Visit &v) { return !(v.eyes & (LEFT | RIGHT)); }),
               visits.end());
  visits_ = std::move(visits);
  skips_ = 0;
  retry_ = UINT64_MAX;
  floor_ = 0;
}

void Tour::succeed(std::vector<Visit> visits) {
  const size_t place = visits_.empty() ? 0 : next_ % visits_.size();
  adopt(std::move(visits));
  next_ = visits_.size() + (place < visits_.size() ? place : 0);
}

Fault Tour::start(std::vector<Visit> visits, bool repeat, uint64_t at) {
  for (const Visit &v : visits) {
    if (v.ref.shape.invalid())
      return Fault::Shape;
    // A raster visit's period is drawn once here, where its target holds.
    if (v.ref.shape.kind == Shape::Kind::Raster && v.ref.target.kind != Target::Kind::Track)
      for (int e : eyes(v.eyes))
        if (lane(e).leavesRange(refOf(v, e, v.ref.phase_anchor_us)))
          return Fault::Range;
  }
  adopt(std::move(visits));
  repeat_ = repeat;
  next_ = round_ = 0;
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
    for (int e : eyes(x.skipped ? 0 : x.eyes))
      free_[e] = std::max(free_[e], x.window.close_us);
  // What the previous visits planned past that is the new visits' to plan:
  // an eye leaves from where it is once free, never from a transfer of a
  // visit the new list dropped.
  for (int e = 0; e < 2; e++) {
    lane(e).unplan(free_[e]);
    warm(e);
    warmStrays(e, free_[e]);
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
  j.start(lane(e).config().nominal, lane(e).at(double(from)), from);
  advance(e, free_[e]);
}

bool Tour::strayRound() const {
  return round_ % STRAY_ROUNDS == 0;
}

void Tour::Judge::start(const Mirror::Plant (&plant)[2], Vec2 rest, uint64_t from) {
  on = true;
  for (int a = 0; a < 2; a++) {
    on = on && axis[a].configure(plant[a], float(TICK_US));
    axis[a].reset(float(a ? rest.y : rest.x));
  }
  t_us = from;
}

void Tour::warmStrays(int e, uint64_t until) {
  std::vector<Stray> &out = strays_[e];
  out.clear();
  const Lane &l = lane(e);
  if (!l.modelled())
    return;
  const uint64_t from = until > WARM_US ? until - WARM_US : 0;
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
    const Mirror::Plant stepped[2] = {Mirror::stepped(corner[0], float(TICK_US)),
                                      Mirror::stepped(corner[1], float(TICK_US))};
    s.judge.start(stepped, rest, from);
    for (int a = 0; a < 2; a++) {
      double own[Mirror::MAX_ORDER + 1];
      Mirror::inverse(corner[size_t(a)], own);
      s.steady[a][0] = modelled[a][1] - own[1];
      s.steady[a][1] = modelled[a][2] - own[2];
    }
    if (s.judge.on && out.size() < 16)
      out.push_back(s);
  }
  advanceStrays(e, until);
}

void Tour::advanceStrays(int e, uint64_t until) {
  std::vector<Stray> &all = strays_[e];
  if (all.empty())
    return;
  for (uint64_t t = all[0].judge.t_us; t + TICK_US <= until; t += TICK_US) {
    const Vec2 command = lane(e).at(double(t));
    for (Stray &s : all) {
      s.judge.step(command);
      s.judge.t_us = t + TICK_US;
    }
  }
}

double Tour::strays(int e, const Reference &ref, uint64_t leave, uint64_t land, const Window &w) {
  if (strays_[e].empty() || w.close_us <= w.open_us)
    return 0;
  // Mirrors left behind by the rounds between two predictions start again
  // from the plant memory before this one: replaying the rounds would hold
  // the planner past its reserve.
  if (strays_[e][0].judge.t_us + WARM_US < leave)
    warmStrays(e, leave);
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
      y[k] = judges[k].step(c);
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
  // Farther than any mirror tilts, the prediction has left its model: none,
  // and the spread's mirrors start again from the command.
  if (!(worst < MAX_STRAY_RAD)) {
    warmStrays(e, leave);
    return -1;
  }
  return worst;
}

uint64_t Tour::closed(const Visit &v) const {
  uint64_t out = 0;
  for (int e : eyes(v.eyes))
    out = std::max(out, free_[e]);
  return out;
}

uint64_t Tour::gapped(const Visit &v, uint64_t left, uint64_t autoOpen) const {
  const uint64_t from = closed(v);
  if (jumps_.manual_us)
    return from + jumps_.manual_us;
  if (jumps_.quality >= 1)
    return autoOpen;
  return from + uint64_t(std::llround(jumps_.quality * double(autoOpen - std::min(autoOpen, left))));
}

uint64_t Tour::quickest(const Visit &v, const std::array<Reference, 2> &ref, const uint64_t (&leave)[2],
                        uint64_t wanted, uint64_t latest) {
  const auto fits = [&](uint64_t land) {
    for (int e : eyes(v.eyes)) {
      if (land <= leave[e])
        return false;
      const uint64_t T = land - leave[e];
      if (T < lane(e).config().max_transfer_us &&
          !(lane(e).modelled() ? lane(e).transferFits(ref[size_t(e)], leave[e], uint32_t(T))
                               : T >= lane(e).transferTo(ref[size_t(e)], leave[e])))
        return false;
    }
    return true;
  };
  if (wanted < latest && fits(wanted))
    return wanted;
  // Short of that, each eye's shortest transfer, where they land together.
  uint64_t shortest = 0;
  for (int e : eyes(v.eyes))
    shortest = std::max(shortest, leave[e] + lane(e).transferTo(ref[size_t(e)], leave[e]));
  if (shortest < latest && fits(shortest))
    return shortest;
  return fits(latest) ? latest : 0;
}

void Tour::advance(int e, uint64_t until) {
  Judge &j = judge_[e];
  if (!j.on)
    return;
  for (; j.t_us + TICK_US <= until; j.t_us += TICK_US)
    j.step(lane(e).at(double(j.t_us)));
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
    if (peak(j.step(trial.at(double(t))) - target) > tolerance)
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

uint64_t Tour::rowAnchor(const Visit &v, int e, uint64_t leave) {
  const uint32_t P = refOf(v, e, 0).shape.period();
  if (!v.free_phase) {
    const Reference r = refOf(v, e, v.ref.phase_anchor_us);
    return boundary(leave + lane(e).transferTo(r, leave, false), r.phase_anchor_us, P);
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

Tour::Landing Tour::rowLanding(const Visit &v, uint32_t dwell) {
  Landing l;
  for (int e : eyes(v.eyes)) {
    l.leave[e] = lane(e).onLine(std::max(free_[e], lane(e).earliest()));
    l.land = std::max(l.land, rowAnchor(v, e, l.leave[e]));
  }
  // The window from the period start, in mirror time: on every eye's sweep,
  // or centred on it inside the row when the sweep is shorter, and after
  // the settling.
  int64_t offset = v.settle_us;
  for (int e : eyes(v.eyes))
    offset = std::max(offset, int64_t(trail(e)) + rowOpen(v, e, dwell));
  l.offset_us = uint64_t(std::max<int64_t>(offset, 0));
  l.ready = l.land + l.offset_us;
  return l;
}

void Tour::anchorRow(const Visit &v, Landing &l, uint64_t &open) {
  uint64_t &anchor = l.land;
  if (v.free_phase) {
    anchor = open - l.offset_us;
    // The window may land the row later than the transfer found: the
    // transfer to where it lands must fit too.
    const auto rows = [&] { return std::array<Reference, 2>{refOf(v, 0, anchor), refOf(v, 1, anchor)}; };
    for (uint64_t step = 250; !landsWithin(v, l.leave, anchor, rows()); step *= 2) {
      open = anchor + l.offset_us + step;
      if (v.code_period_us)
        open = boundary(open, v.code_anchor_us, v.code_period_us);
      anchor = open - l.offset_us;
    }
  } else {
    const uint32_t P = refOf(v, 0, 0).shape.period();
    while (anchor + l.offset_us + P <= open)
      anchor += P;
  }
  for (int e = 0; e < 2; e++)
    l.ref[e] = refOf(v, e, anchor);
}

bool Tour::landsWithin(const Visit &v, const uint64_t (&leave)[2], uint64_t land,
                       const std::array<Reference, 2> &ref) {
  for (int e : eyes(v.eyes))
    if (land > leave[e] && land - leave[e] < lane(e).config().max_transfer_us &&
        !lane(e).transferFits(ref[size_t(e)], leave[e], uint32_t(land - leave[e])))
      return false;
  return true;
}

namespace {
// Entry phases a free-phase periodic visit tries.
constexpr unsigned FREE_PHASES = 8;
} // namespace

Tour::Landing Tour::pointLanding(const Visit &v, uint32_t dwell) {
  uint64_t leave[2] = {};
  for (int e : eyes(v.eyes))
    leave[e] = lane(e).landed(free_[e]);
  // What the eyes draw with the shape's phase at `anchor`.
  using Refs = std::array<Reference, 2>;
  const auto drawn = [&](uint64_t anchor) { return Refs{refOf(v, 0, anchor), refOf(v, 1, anchor)}; };
  // The landing on `ref`, or none (0) when it is no sooner than `before`.
  const auto landing = [&](const Refs &ref, uint64_t before = 0) {
    uint64_t land = 0;
    for (int e : eyes(v.eyes)) {
      if (!before) {
        land = std::max(land, leave[e] + lane(e).transferTo(ref[size_t(e)], leave[e]));
        continue;
      }
      if (before <= leave[e])
        return uint64_t(0);
      const uint32_t T = lane(e).transferBelow(ref[size_t(e)], leave[e], uint32_t(before - leave[e]));
      if (!T)
        return uint64_t(0);
      land = std::max(land, leave[e] + T);
    }
    return land;
  };
  // A periodic shape entered at a free phase lands where the transfer onto
  // it is shortest: its anchor is searched over the period.
  Refs ref = drawn(v.ref.phase_anchor_us);
  uint64_t land = landing(ref);
  const uint32_t period = v.ref.shape.kind == Shape::Kind::None ? 0 : v.ref.shape.period();
  if (v.free_phase && period && search_) {
    // Phases are counted from the shape the lane leaves, so a repeating
    // tour meets the same entry again.
    const int e = v.eyes & 1 ? 0 : 1;
    const Reference &left = lane(e).following(leave[e]);
    const uint64_t from = left.shape.kind == Shape::Kind::None ? leave[e] : left.phase_anchor_us;
    const auto entered = [&](unsigned k) { return drawn(from + uint64_t(period) * k / FREE_PHASES); };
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
      const Refs r = entered(phase);
      if (const uint64_t l = landing(r, land); l && l < land)
        ref = r, land = l, best = phase;
    }
    entry_[v.id] = best;
  }
  // Every eye lands then: a longer transfer than an eye's own must fit too.
  for (uint64_t step = 250; !landsWithin(v, leave, land, ref); step *= 2)
    land += step;
  uint64_t lead = 0;
  for (int e : eyes(held(v.ref) ? 0 : v.eyes))
    lead = std::max(lead, trail(e));
  uint64_t ready = land + v.settle_us + lead;
  if (held(v.ref))
    for (int e : eyes(v.eyes))
      if (judge_[e].on) {
        advance(e, leave[e]);
        ready = std::max(ready, settled(e, v, leave[e], land, ready, dwell));
      }
  // A quicker gap leaves as the window closes, cutting a move short, unless
  // no transfer from there fits the caps; then it lands that move first.
  const uint64_t open = gapped(v, std::max(leave[0], leave[1]), ready);
  if (open < ready) {
    uint64_t now[2] = {};
    for (int e : eyes(v.eyes))
      now[e] = std::max(free_[e], lane(e).earliest());
    const uint64_t wanted = std::max(open, lead) - lead;
    if (const uint64_t quick = quickest(v, ref, now, wanted, land)) {
      land = quick;
      std::copy(now, now + 2, leave);
    } else if (const uint64_t landed = quickest(v, ref, leave, wanted, land)) {
      land = landed;
    }
  }
  return {{ref[0], ref[1]}, {leave[0], leave[1]}, land, open};
}

bool Tour::plan(const Visit &v) {
  const bool row = v.ref.shape.kind == Shape::Kind::Raster && v.ref.target.kind != Target::Kind::Code;
  Exposure x{next_id_++, v.id, v.eyes, {}, camerasOf(v)};
  uint32_t dwell = v.dwell_us;
  for (unsigned c = 0; c < CAMERAS; c++)
    if (x.cameras & (1u << c))
      dwell = std::max(dwell, v.pulse_us[c]);
  Landing l = row ? rowLanding(v, dwell) : pointLanding(v, dwell);
  uint64_t open = row ? gapped(v, std::max(l.leave[0], l.leave[1]), l.ready) : l.ready;
  const auto hold = [&](uint64_t until, Bound bound) {
    if (until > open)
      open = until, x.bound = bound;
  };
  // A row opens on its sweep, the transfer onto it the shortest that fits.
  hold(l.ready, Bound::Transfer);
  hold(floor_, Bound::Deadline);
  for (unsigned c = 0; c < CAMERAS; c++)
    if ((x.cameras & (1u << c)) && dwell) {
      x.pulse_us[c] = v.pulse_us[c] ? v.pulse_us[c] : dwell;
      hold(busy_[c], Bound::Readout);
    }
  uint64_t ready = open;
  if (v.code_period_us)
    hold(boundary(open, v.code_anchor_us, v.code_period_us), Bound::Code);
  if (row) {
    const uint64_t asked = open;
    anchorRow(v, l, open);
    // The eyes land past the boundary asked for: they wait only from there.
    if (open > asked)
      x.bound = Bound::Transfer, ready = asked;
  }
  x.window = {open, open + dwell};
  x.phase_anchor_us = l.ref[0].phase_anchor_us;
  const uint64_t from = closed(v);
  x.jump_us = uint32_t(std::min<uint64_t>(open - std::min(open, from), UINT32_MAX));
  if (v.deadline_us != NO_DEADLINE && open - ready > v.deadline_us) {
    x.skipped = true;
    planned_.push_back(x);
    retry_ = std::min(retry_, open - v.deadline_us);
    return false;
  }
  if (strayRound())
    for (int e : eyes(v.eyes))
      x.stray_rad = std::max(x.stray_rad, strays(e, l.ref[e], l.leave[e], l.land, x.window));
  for (int e : eyes(v.eyes)) {
    lane(e).visit(l.ref[e], l.leave[e], l.land);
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
    for (int e : eyes(v.eyes))
      leave = std::min(leave, std::max(free_[e], lane(e).earliest()));
    if (leave > until + ahead)
      break;
    if (next_ && next_ % visits_.size() == 0)
      round_++;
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
