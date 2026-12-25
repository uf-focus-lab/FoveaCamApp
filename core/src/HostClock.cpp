// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include "HostClock.h"

#include <chrono>
#include <thread>

#include <Aravis/ClockCalibration.h>

namespace {

class SteadyClock final : public HostClock {
public:
  int64_t nowNs() override { return Arv::steadyNowNs(); }
  void sleep(int64_t ns) override { std::this_thread::sleep_for(std::chrono::nanoseconds(ns)); }
  void background(std::function<void()> job) override { std::thread(std::move(job)).detach(); }
};

} // namespace

HostClock &HostClock::steady() {
  static SteadyClock &clock = *new SteadyClock;
  return clock;
}
