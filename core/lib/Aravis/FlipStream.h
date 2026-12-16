// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

// Reverses the rows of every frame whose nearest trajectory anchor edge
// (within the tolerance) is marked `flip`; every other frame passes through by
// header. Anchors arrive from JS in trigger order into a bounded pool.
// spec: docs/spec/orchestration/core-streams.md#flip-stream

#include <atomic>
#include <cstdint>
#include <deque>
#include <iterator>
#include <mutex>

#include "Chain.h"

namespace Arv {

struct FlipAnchor {
  int64_t tStart = 0; // trusted host ns, exposure start
  int64_t tEnd = 0;   // trusted host ns, exposure end, >= tStart
  bool flip = false;
};

inline uint64_t flipAbsDiff(int64_t a, int64_t b) {
  return a >= b ? static_cast<uint64_t>(a) - static_cast<uint64_t>(b)
                : static_cast<uint64_t>(b) - static_cast<uint64_t>(a);
}

class FlipStream : public FrameBrick<NoParams> {
public:
  FlipStream(Source source, std::string name, int64_t toleranceNs,
             size_t anchorCap)
      : FrameBrick(std::move(source), std::move(name), "flip", {}),
        toleranceNs_(toleranceNs), anchorCap_(anchorCap ? anchorCap : 1) {}
  ~FlipStream() override {
    interrupt();
    shutdown();
  }

  void pushAnchor(const FlipAnchor &a) {
    std::scoped_lock lk(anchorMutex_);
    anchors_.push_back(a);
    while (anchors_.size() > anchorCap_) {
      anchors_.pop_front();
      anchorDrops_.fetch_add(1, std::memory_order_relaxed);
    }
  }

  uint64_t frames() const { return frames_.load(std::memory_order_relaxed); }
  uint64_t flipped() const { return flipped_.load(std::memory_order_relaxed); }
  uint64_t unmatched() const {
    return unmatched_.load(std::memory_order_relaxed);
  }
  uint64_t anchorDrops() const {
    return anchorDrops_.load(std::memory_order_relaxed);
  }
  size_t anchorPoolSize() {
    std::scoped_lock lk(anchorMutex_);
    return anchors_.size();
  }
  // Mean signed (frame stamp - matched edge) since the previous call, ns.
  double takeMatchedSkewNs() {
    std::scoped_lock lk(anchorMutex_);
    const double mean = skewCount_ ? skewSum_ / double(skewCount_) : 0.0;
    skewSum_ = 0.0;
    skewCount_ = 0;
    return mean;
  }
  int64_t toleranceNs() const { return toleranceNs_; }

protected:
  bool render(const NoParams &, const OwnedFrame &in,
              BrickOutput &out) override {
    const Match m = matchAndPrune(static_cast<int64_t>(in.deviceTimestamp));
    frames_.fetch_add(1, std::memory_order_relaxed);
    if (m == Match::Flip) {
      cv::flip(in.mat, buf_, 0);
      out.mat = buf_;
      flipped_.fetch_add(1, std::memory_order_relaxed);
    } else {
      out.mat = in.mat; // the tap's private copy, shared by refcount
      if (m == Match::None)
        unmatched_.fetch_add(1, std::memory_order_relaxed);
    }
    return true;
  }

private:
  enum class Match { None, Pass, Flip };

  // Nearest anchor edge within ±toleranceNs of `ts` (ties: the older anchor,
  // then tStart), then prune what can never match a later frame.
  Match matchAndPrune(int64_t ts) {
    std::scoped_lock lk(anchorMutex_);
    const uint64_t tol = static_cast<uint64_t>(toleranceNs_); // >= 0 (NAPI)
    auto best = anchors_.end();
    uint64_t bestDiff = 0;
    int64_t bestEdge = 0;
    for (auto it = anchors_.begin(); it != anchors_.end(); ++it) {
      const int64_t edges[2] = {it->tStart, it->tEnd};
      for (const int64_t edge : edges) {
        const uint64_t diff = flipAbsDiff(ts, edge);
        if (diff > tol)
          continue;
        // Strict `<`: iteration is oldest anchor first and tStart before
        // tEnd, so a tie keeps the older anchor / the earlier edge.
        if (best == anchors_.end() || diff < bestDiff) {
          best = it;
          bestDiff = diff;
          bestEdge = edge;
        }
      }
    }
    // Prune (frames arrive in timestamp order). With a winner: an anchor
    // whose BOTH edges (i.e. its tEnd) lie before the matched edge can never
    // be nearer to a later frame than that edge is. With no winner: an anchor
    // whose tEnd is below ts − toleranceNs can never match again.
    Match m = Match::None;
    if (best != anchors_.end()) {
      m = best->flip ? Match::Flip : Match::Pass;
      // Signed skew: bestDiff <= tol <= INT64_MAX, so it fits an int64.
      const int64_t skew = ts >= bestEdge ? static_cast<int64_t>(bestDiff)
                                          : -static_cast<int64_t>(bestDiff);
      skewSum_ += static_cast<double>(skew);
      ++skewCount_;
      for (auto it = anchors_.begin(); it != anchors_.end();)
        it = (it->tEnd < bestEdge) ? anchors_.erase(it) : std::next(it);
    } else {
      for (auto it = anchors_.begin(); it != anchors_.end();)
        it = (it->tEnd < ts && flipAbsDiff(ts, it->tEnd) > tol)
                 ? anchors_.erase(it)
                 : std::next(it);
    }
    return m;
  }

  const int64_t toleranceNs_;
  const size_t anchorCap_;

  std::mutex anchorMutex_; // pool + skew: JS writer, brick reader
  std::deque<FlipAnchor> anchors_;
  double skewSum_ = 0.0;
  uint64_t skewCount_ = 0;

  std::atomic<uint64_t> frames_{0}, flipped_{0}, unmatched_{0},
      anchorDrops_{0};
};

} // namespace Arv
