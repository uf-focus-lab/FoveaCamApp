// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <cstddef>
#include <cstdint>
#include <deque>
#include <mutex>

namespace Motion {

/**
 * Controller clock against the host clock (Arv::steadyNowNs), fitted from
 * request round trips: the controller stamps `now` somewhere between the host
 * send and receive times. Each bin keeps its fastest round trip; a line fitted
 * through the bin minima gives offset and drift. Thread-safe.
 */
class ClockModel {
public:
  static constexpr int64_t BIN_NS = 200'000'000;
  static constexpr size_t BINS = 50;
  static constexpr int64_t MIN_SPAN_NS = 1'000'000'000;
  static constexpr double MAX_DRIFT = 500e-6;

  struct Summary {
    uint64_t samples = 0;
    size_t bins = 0;
    double driftPpm = 0;
    double residualUs = 0;
    double errorUs = 0;
    double rttMinUs = 0;
    int64_t refHostNs = 0;
    double refControllerUs = 0;
  };

  void add(int64_t sendNs, int64_t recvNs, uint64_t controllerUs);
  bool valid() const;
  double toController(int64_t hostNs) const;
  int64_t toHost(double controllerUs) const;
  /** The most toController(hostNs) can be off, without a sample infinity: by some sample, how far
   *  the line misses it, half its round trip, and the drift since. */
  double errorUs(int64_t hostNs) const;
  Summary summary() const;

private:
  struct Sample {
    int64_t midNs;
    double controllerUs;
    int64_t rttNs;
  };

  void fit();
  double errorAt(int64_t hostNs) const;

  mutable std::mutex mtx_;
  std::deque<Sample> bins_;
  uint64_t samples_ = 0;
  bool valid_ = false;
  int64_t refHostNs_ = 0;
  double refControllerUs_ = 0;
  double rate_ = 1;
  double residualUs_ = 0;
};

} // namespace Motion
