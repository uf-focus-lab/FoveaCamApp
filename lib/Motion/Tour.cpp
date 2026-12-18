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
  for (const Visit &v : visits)
    if (v.ref.shape.invalid())
      return Fault::Shape;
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
  for (auto it = planned_.begin(); it != planned_.end(); ++it)
    if (it->window.open_us >= at + lag) {
      dropped_ = it->id;
      taken_ = std::min<size_t>(taken_, size_t(it - planned_.begin()));
      planned_.erase(it, planned_.end());
      break;
    }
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
  for (int e = 0; e < 2; e++)
    warm(e);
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

bool Tour::plan(const Visit &v) {
  uint64_t leave[2] = {}, land = 0;
  for (int e = 0; e < 2; e++) {
    if (!(v.eyes & (1 << e)))
      continue;
    leave[e] = std::max(free_[e], lane(e).earliest());
    land = std::max(land, leave[e] + lane(e).transferTo(v.ref, leave[e]));
  }
  Exposure x{next_id_++, v.id, v.eyes, {}, camerasOf(v)};
  uint32_t dwell = v.dwell_us;
  for (unsigned c = 0; c < CAMERAS; c++)
    if (x.cameras & (1u << c))
      dwell = std::max(dwell, v.pulse_us[c]);
  uint64_t ready = std::max(land + v.settle_us, floor_);
  for (int e = 0; e < 2; e++)
    if ((v.eyes & (1 << e)) && !held(v.ref))
      ready = std::max(ready, land + v.settle_us + trail(e));
  for (unsigned c = 0; c < CAMERAS; c++)
    if ((x.cameras & (1u << c)) && dwell) {
      x.pulse_us[c] = v.pulse_us[c] ? v.pulse_us[c] : dwell;
      ready = std::max(ready, busy_[c]);
    }
  if (held(v.ref))
    for (int e = 0; e < 2; e++)
      if ((v.eyes & (1 << e)) && judge_[e].on) {
        advance(e, leave[e]);
        ready = std::max(ready, settled(e, v, leave[e], land, ready, dwell));
      }
  const uint64_t open =
      v.code_period_us ? boundary(ready, v.code_anchor_us, v.code_period_us) : ready;
  x.window = {open, open + dwell};
  if (v.deadline_us != NO_DEADLINE && open - ready > v.deadline_us) {
    x.skipped = true;
    planned_.push_back(x);
    retry_ = std::min(retry_, open - v.deadline_us);
    return false;
  }
  for (int e = 0; e < 2; e++) {
    if (!(v.eyes & (1 << e)))
      continue;
    lane(e).visit(v.ref, leave[e], land);
    lane(e).expose({open - std::min(open, trail(e)), x.window.close_us});
    free_[e] = x.window.close_us;
  }
  occupy(x, busy_);
  planned_.push_back(x);
  return true;
}

Fault Tour::extend(uint64_t until) {
  while (!visits_.empty() && (repeat_ || next_ < visits_.size())) {
    const Visit &v = visits_[next_ % visits_.size()];
    uint64_t leave = UINT64_MAX;
    for (int e = 0; e < 2; e++)
      if (v.eyes & (1 << e))
        leave = std::min(leave, std::max(free_[e], lane(e).earliest()));
    if (leave > until)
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
