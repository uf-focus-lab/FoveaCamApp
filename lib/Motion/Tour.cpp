// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include "Tour.h"
#include <algorithm>

namespace Motion {

Tour::Tour(Lane &left, Lane &right, uint32_t lag_us)
    : left_(left), right_(right), lag_us_(lag_us) {}

Tour::Tour(Lane &left, Lane &right) : left_(left), right_(right), lag_us_(0) {}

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
  dropped_ = next_id_;
  for (auto it = planned_.begin(); it != planned_.end(); ++it)
    if (it->window.open_us >= at + lag_us_) {
      dropped_ = it->id;
      taken_ = std::min<size_t>(taken_, size_t(it - planned_.begin()));
      planned_.erase(it, planned_.end());
      break;
    }
  for (int e = 0; e < 2; e++) {
    lane(e).unexpose(at);
    free_[e] = std::max(at, lane(e).earliest());
  }
  for (const Exposure &x : planned_)
    for (int e = 0; e < 2; e++)
      if (x.eyes & (1 << e))
        free_[e] = std::max(free_[e], x.window.close_us - lag_us_);
  return Fault::None;
}

void Tour::plan(const Visit &v) {
  uint64_t leave[2] = {}, land = 0;
  for (int e = 0; e < 2; e++) {
    if (!(v.eyes & (1 << e)))
      continue;
    leave[e] = std::max(free_[e], lane(e).earliest());
    land = std::max(land, leave[e] + lane(e).transferTo(v.ref, leave[e]));
  }
  const Window command{land + v.settle_us, land + v.settle_us + v.dwell_us};
  for (int e = 0; e < 2; e++) {
    if (!(v.eyes & (1 << e)))
      continue;
    lane(e).visit(v.ref, leave[e], land);
    lane(e).expose(command);
    free_[e] = command.close_us;
  }
  const Window window{command.open_us + lag_us_, command.close_us + lag_us_};
  planned_.push_back({next_id_++, v.id, v.eyes, window});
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
    plan(v);
    next_++;
  }
  const Fault l = left_.extend(until), r = right_.extend(until);
  return l != Fault::None ? l : r;
}

std::vector<Exposure> Tour::take() {
  std::vector<Exposure> out(planned_.begin() + taken_, planned_.end());
  taken_ = planned_.size();
  return out;
}

} // namespace Motion
