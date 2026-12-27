// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <cstdint>
#include <functional>

namespace Controller {
class Link;
}
namespace Motion {
class Stream;
}

// The time a controller link and its motion stream live in: every time they
// read, every sleep and every job they hand to another thread goes through it.
// What only their own threads wait on (an inbox, a serial port) does not: a
// stepped clock's owner runs those threads' work itself.
// spec: docs/spec/orchestration/motion-stream.md#clock
class HostClock {
public:
  virtual ~HostClock() = default;

  // Monotonic host time, the domain of Arv::steadyNowNs.
  virtual int64_t nowNs() = 0;
  virtual void sleep(int64_t ns) = 0;
  // Runs `job` once off the calling thread.
  virtual void background(std::function<void()> job) = 0;
  // Whether the clock's owner calls Link::receive and Stream::cycle itself,
  // on one thread: neither then starts a thread of its own.
  virtual bool stepped() const { return false; }
  // Tells that owner which link and stream are its to run, until they are not.
  virtual void drive(Controller::Link &, bool) {}
  virtual void drive(Motion::Stream &, bool) {}

  // The process's clock, which no exit takes from a job still running.
  static HostClock &steady();
};
