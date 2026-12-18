// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <cstdint>

// The phase of a periodic interrupt, from its arrival times: the earliest
// arrival, which no delay can move earlier. An arrival before the expected
// time takes over at once; when every arrival of WINDOW ticks comes later,
// the phase moves to the earliest of them, so a steady delay locks within a
// window. A tick is late when ticks were missed, or when it came more than
// TOLERANCE after both the phase and the previous arrival.
template <uint32_t PERIOD, uint32_t TOLERANCE, uint32_t WINDOW> class Cadence {
public:
  struct Tick {
    uint64_t nominal;  // the sample time of this tick
    uint64_t lateness; // arrival after the expected time
    uint64_t early;    // arrival before the expected time
    uint32_t missed;   // whole periods skipped
    bool late;
  };

  Tick next(uint64_t now) {
    Tick t{now, 0, 0, 0, false};
    if (!started_) {
      started_ = true;
      nominal_ = previous_ = now;
      return t;
    }
    const uint64_t due = nominal_ + PERIOD;
    const uint64_t gap = now - previous_;
    previous_ = now;
    if (now < due) {
      t.early = due - now;
      nominal_ = now;
    } else {
      t.lateness = now - due;
      t.missed = uint32_t(t.lateness / PERIOD);
      nominal_ = due + uint64_t(t.missed) * PERIOD;
    }
    t.nominal = nominal_;
    t.late = t.missed > 0 || (t.lateness > TOLERANCE && gap > PERIOD + TOLERANCE);
    const uint64_t behind = now - nominal_;
    if (behind < earliest_) earliest_ = behind;
    if (++seen_ == WINDOW) {
      nominal_ += earliest_;
      earliest_ = UINT64_MAX;
      seen_ = 0;
    }
    return t;
  }

private:
  bool started_ = false;
  uint64_t nominal_ = 0, previous_ = 0;
  uint64_t earliest_ = UINT64_MAX;
  uint32_t seen_ = 0;
};
