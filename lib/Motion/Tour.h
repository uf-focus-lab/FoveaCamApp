// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include "Lane.h"

namespace Motion {

constexpr uint8_t LEFT = 1, RIGHT = 2;

struct Visit {
  uint32_t id = 0;
  Reference ref;
  uint8_t eyes = LEFT | RIGHT;
  uint32_t settle_us = 0;
  uint32_t dwell_us = 0;
};

struct Exposure {
  uint32_t id;
  uint32_t visit_id;
  uint8_t eyes;
  Window window;
};

// Ordered visits on both lanes. The eyes of a visit land together; an eye
// that is free earlier starts its transfer earlier.
class Tour {
public:
  // Ideal lanes whose mirror follows the command `lag_us` late: exposure
  // windows are in trigger time, lane windows and transfers in command time.
  Tour(Lane &left, Lane &right, uint32_t lag_us);
  // Lanes whose plants model the lag: exposure windows, lane windows and
  // transfers are all in mirror time, and the next transfer leaves as the
  // mirror window closes.
  Tour(Lane &left, Lane &right);

  // Plan `visits` from `at_us` (command time). Exposures whose command window
  // opens at or after `at_us` are dropped; firstDropped() names the first.
  // A visit with an undrawable shape refuses the whole list.
  Fault start(std::vector<Visit> visits, bool repeat, uint64_t at_us);
  Fault extend(uint64_t until_us);
  std::vector<Exposure> take();
  uint32_t firstDropped() const { return dropped_; }
  const std::vector<Exposure> &planned() const { return planned_; }

private:
  Lane &lane(int eye) { return eye ? right_ : left_; }
  void plan(const Visit &v);

  Lane &left_, &right_;
  uint32_t lag_us_;
  std::vector<Visit> visits_;
  bool repeat_ = false;
  size_t next_ = 0;
  uint64_t free_[2] = {0, 0};
  uint32_t next_id_ = 0, dropped_ = 0;
  size_t taken_ = 0;
  std::vector<Exposure> planned_;
};

} // namespace Motion
