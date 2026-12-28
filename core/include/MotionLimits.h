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

// A track's sample stamped more than `mostNs` ahead of the clock, or refused
// for another reason, is not taken, and is told of once until one is.
class StampGate {
public:
  enum class Verdict : uint8_t { Taken, Tell, Told };
  explicit StampGate(int64_t mostNs) : mostNs_(mostNs) {}

  Verdict sample(uint32_t track, int64_t aheadNs) {
    if (aheadNs <= mostNs_) {
      refused_.erase(track);
      return Verdict::Taken;
    }
    return refuse(track);
  }
  Verdict refuse(uint32_t track) { return refused_.insert(track).second ? Verdict::Tell : Verdict::Told; }
  void forget(uint32_t track) { refused_.erase(track); }

private:
  const int64_t mostNs_;
  std::set<uint32_t> refused_;
};

// A head refused as late is planned again under twice the lead, `mostUs` at
// most, until the controller holds one.
class HeadLead {
public:
  HeadLead(uint32_t firstUs, uint32_t mostUs) : firstUs_(firstUs), mostUs_(mostUs), us_(firstUs) {}

  uint32_t us() const { return us_; }
  bool longest() const { return us_ >= mostUs_; }
  void late() { us_ = std::min(us_ * 2, mostUs_); }
  void held() { us_ = firstUs_; }

private:
  const uint32_t firstUs_, mostUs_;
  uint32_t us_;
};

// A restart sooner than `cleanNs` after the last waits, twice as long each time
// in a row; one after a clean run goes at once and starts the count over.
class Restarts {
public:
  Restarts(int64_t firstNs, int64_t mostNs, int64_t cleanNs)
      : firstNs_(firstNs), mostNs_(mostNs), cleanNs_(cleanNs) {}

  bool due(int64_t nowNs) const { return nowNs >= dueNs_; }
  void restarted(int64_t nowNs) {
    const bool again = nowNs - lastNs_ < cleanNs_;
    waitNs_ = again ? std::clamp(waitNs_ * 2, firstNs_, mostNs_) : 0;
    inRow_ = again ? inRow_ + 1 : 1;
    lastNs_ = nowNs;
    dueNs_ = nowNs + waitNs_;
  }
  int inRow() const { return inRow_; }
  int64_t lastNs() const { return lastNs_; }
  int64_t waitNs() const { return waitNs_; }
  void ended() { inRow_ = 0; }

private:
  const int64_t firstNs_, mostNs_, cleanNs_;
  int64_t lastNs_ = 0, dueNs_ = 0, waitNs_ = 0;
  int inRow_ = 0;
};

} // namespace Motion
