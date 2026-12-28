// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <algorithm>
#include <cstdint>
#include <set>

namespace Motion {

// A host that leaves a probe unanswered for `staleNs` is stale until it answers.
class HostGate {
public:
  HostGate(int64_t everyNs, int64_t staleNs) : everyNs_(everyNs), staleNs_(staleNs) {}

  // Whether to probe the host now; it last answered at `aliveNs`.
  bool probes(int64_t nowNs, int64_t aliveNs) {
    if (nowNs - probedNs_ < everyNs_)
      return false;
    probedNs_ = nowNs;
    if (aliveNs >= unansweredNs_)
      unansweredNs_ = nowNs;
    return true;
  }
  // Whether it went stale just now.
  bool lost(int64_t nowNs, int64_t aliveNs) {
    const bool was = stale_;
    stale_ = aliveNs < unansweredNs_ && nowNs - unansweredNs_ > staleNs_;
    return stale_ && !was;
  }
  bool stale() const { return stale_; }

private:
  const int64_t everyNs_, staleNs_;
  int64_t probedNs_ = 0;
  // The first probe since its last answer.
  int64_t unansweredNs_ = 0;
  bool stale_ = false;
};

// A tour that starves MOST times, each soon after the one before or the restart
// after it, ends.
class StarvedTour {
public:
  static constexpr int MOST = 3;
  // What one starvation reports within `sameNs` counts once.
  StarvedTour(int64_t sameNs, int64_t soonNs) : sameNs_(sameNs), soonNs_(soonNs) {}

  // Whether the tour ends with the underrun at `nowNs`; it last restarted at
  // `restartedNs`.
  bool ends(int64_t nowNs, int64_t restartedNs) {
    if (nowNs - starvedNs_ < sameNs_)
      return false;
    times_ = nowNs - std::max(starvedNs_, restartedNs) < soonNs_ ? times_ + 1 : 1;
    starvedNs_ = nowNs;
    return times_ >= MOST;
  }
  void ended() { times_ = 0; }

private:
  const int64_t sameNs_, soonNs_;
  int64_t starvedNs_ = 0;
  int times_ = 0;
};

// A track's sample stamped more than `mostNs` ahead of the clock is not taken,
// and is told of once until one is.
class StampGate {
public:
  enum class Verdict : uint8_t { Taken, Tell, Told };
  explicit StampGate(int64_t mostNs) : mostNs_(mostNs) {}

  Verdict sample(uint32_t track, int64_t aheadNs) {
    if (aheadNs <= mostNs_) {
      ahead_.erase(track);
      return Verdict::Taken;
    }
    return ahead_.insert(track).second ? Verdict::Tell : Verdict::Told;
  }
  void forget(uint32_t track) { ahead_.erase(track); }

private:
  const int64_t mostNs_;
  std::set<uint32_t> ahead_;
};

} // namespace Motion
