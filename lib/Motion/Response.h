// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include "Mirror.h"
#include "Types.h"
#include <array>
#include <cstdint>
#include <deque>
#include <utility>
#include <vector>

namespace Motion {

// The tilt, in d, a plant makes of a command written every tick, per axis,
// sampled on a grid and rewindable to any sample it kept. The plant's delay
// counts the hold (Mirror::stepped).
class Response {
public:
  using Sample = std::pair<uint64_t, Vec2>;

  // False when a plant's delay exceeds the model's delay line.
  bool configure(const Mirror::Plant (&plant)[2], uint32_t tick_us, uint32_t step_us) {
    tick_us_ = tick_us;
    step_us_ = step_us;
    marks_.clear();
    on_ = axis_[0].configure(Mirror::stepped(Mirror::inDrive(plant[0]), float(tick_us)), float(tick_us)) &&
          axis_[1].configure(Mirror::stepped(Mirror::inDrive(plant[1]), float(tick_us)), float(tick_us));
    return on_;
  }
  bool configured() const { return on_; }
  void reset() { on_ = false; }

  // Samples on the grid within [from, until) under `command(t)` for t below
  // the last of them, resumed from the latest kept state within `warm_us`
  // before `from` and before `changed_us`, where `command` may first differ
  // from what earlier samples saw; else after `warm_us` of `command` from
  // rest. `command` covers that past as it was played.
  template <class Command>
  std::vector<Sample> sample(uint64_t from, uint64_t until, uint64_t warm_us, Command command,
                             uint64_t changed_us = UINT64_MAX) {
    std::vector<Sample> out;
    if (!on_)
      return out;
    from = (from + step_us_ - 1) / step_us_ * step_us_;
    while (!marks_.empty() && marks_.back().t_us >= std::min(from, changed_us))
      marks_.pop_back();
    if (!marks_.empty() && marks_.back().t_us + warm_us < from)
      marks_.clear();
    uint64_t t;
    if (!marks_.empty()) {
      t = marks_.back().t_us;
      for (int a = 0; a < 2; a++)
        axis_[a].restore(marks_.back().state[a]);
    } else {
      t = (from > warm_us ? from - warm_us : 0) / step_us_ * step_us_;
      const Vec2 rest = command(double(t));
      axis_[0].reset(float(rest.x));
      axis_[1].reset(float(rest.y));
    }
    Vec2 y;
    while (t + step_us_ < until) {
      for (uint64_t k = t; k < t + step_us_; k += tick_us_) {
        const Vec2 c = command(double(k));
        y = {axis_[0].step(float(c.x)), axis_[1].step(float(c.y))};
      }
      t += step_us_;
      marks_.push_back({t, {axis_[0].state(), axis_[1].state()}});
      if (t >= from)
        out.push_back({t, y});
    }
    return out;
  }

  // Drop kept states from `from_us` on: the commands there changed.
  void rewind(uint64_t from_us) {
    while (!marks_.empty() && marks_.back().t_us >= from_us)
      marks_.pop_back();
  }

  // Drop kept states before `before_us`, keeping the latest of them.
  void forget(uint64_t before_us) {
    while (marks_.size() > 1 && marks_[1].t_us <= before_us)
      marks_.pop_front();
  }

private:
  struct Mark {
    uint64_t t_us;
    std::array<Mirror::Forward::State, 2> state;
  };
  bool on_ = false;
  uint32_t tick_us_ = 1, step_us_ = 1;
  Mirror::Forward axis_[2];
  std::deque<Mark> marks_;
};

} // namespace Motion
