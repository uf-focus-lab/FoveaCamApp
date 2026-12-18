// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// Licensed under the MIT license.
#pragma once

#include <algorithm>
#include <bitset>
#include <utility>
#include <vector>

namespace Arv {
// Each bit represents a possible batch for the most recent device timestamp.
// Timing narrows the set without requiring the first tapped frame to be batch
// zero.
class RasterCadence {
public:
  static constexpr size_t capacity = 256;
  explicit RasterCadence(std::vector<uint64_t> intervals)
      : intervals_(std::move(intervals)),
        all_(Phases{}.set() >> (capacity - intervals_.size())),
        candidates_(all_),
        // Keep physically similar gaps as competing phases. A tiny final
        // flyback must not make timestamp jitter invalidate ordinary gaps.
        tolerance_(std::min<uint64_t>(
            50'000,
            *std::min_element(intervals_.begin(), intervals_.end()) / 4)) {}

  void reset() {
    candidates_ = all_;
    stamp_ = sequence_ = 0;
  }

  bool advance(uint64_t stamp, uint64_t sequence) {
    Phases next;
    bool possibleDrop = false;
    if (sequence_ && sequence > sequence_ && sequence - sequence_ == 1 &&
        stamp_ && stamp > stamp_) {
      const auto elapsed = stamp - stamp_;
      for (size_t start = 0; start < intervals_.size(); ++start) {
        if (!candidates_[start]) continue;
        size_t phase = start;
        auto remaining = elapsed;
        // A long gap can also be a sum of shorter gaps. Discard the old
        // window if either interpretation remains possible.
        for (size_t steps = 1; steps <= intervals_.size(); ++steps) {
          const auto gap = intervals_[phase];
          if (gap > remaining && gap - remaining > tolerance_) break;
          phase = (phase + 1) % intervals_.size();
          if (remaining > gap && remaining - gap > tolerance_) {
            remaining -= gap;
            continue;
          }
          if (steps == 1)
            next.set(phase);
          else
            possibleDrop = true;
          break;
        }
      }
    }
    stamp_ = stamp;
    sequence_ = sequence;
    candidates_ = next.any() && !possibleDrop ? next : all_;
    return next.any() && !possibleDrop;
  }

  size_t phase() const {
    if (candidates_.count() == 1)
      for (size_t i = 0; i < intervals_.size(); ++i)
        if (candidates_[i]) return i;
    return intervals_.size();
  }

private:
  const std::vector<uint64_t> intervals_;
  using Phases = std::bitset<capacity>;
  const Phases all_;
  Phases candidates_;
  const uint64_t tolerance_;
  uint64_t stamp_ = 0, sequence_ = 0;
};
} // namespace Arv
