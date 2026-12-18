// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <chrono>
#include <condition_variable>
#include <deque>
#include <mutex>

#include "MotionPorts.h"
#include "PortPipe.h"

namespace Motion {

// A frame brick's IN port for the motion stream's exposure events: the link
// thread fills it, the brick's thread finds the exposure behind each frame.
class ExposureInbox {
public:
  using Ptr = std::shared_ptr<ExposureInbox>;
  static constexpr size_t DEPTH = 512;

  static Ptr create(std::string nodeId) {
    auto inbox = std::make_shared<ExposureInbox>();
    std::weak_ptr<ExposureInbox> weak = inbox;
    inbox->port_ = PortPipe::makeInPort<ExposureEvent::Ptr>(
        std::move(nodeId), "exposures", EXPOSURE_TAG, [weak](const ExposureEvent::Ptr &e) {
          if (auto self = weak.lock())
            self->push(e);
        });
    return inbox;
  }

  PortPipe::InPort::Ptr port() const { return port_; }

  // A link holds a copy of the port's sink.
  bool linked() const { return port_->sink.use_count() > 1; }

  void push(const ExposureEvent::Ptr &e) {
    if (!e)
      return;
    {
      std::scoped_lock lk(mtx_);
      if (events_.size() == DEPTH)
        events_.pop_front();
      events_.push_back(e);
    }
    cv_.notify_all();
  }

  // The exposure whose window holds `stampNs` within `toleranceNs`, waiting
  // up to `waitNs` for it to arrive; null when none does.
  ExposureEvent::Ptr match(int64_t stampNs, int64_t toleranceNs, int64_t waitNs) {
    std::unique_lock lk(mtx_);
    ExposureEvent::Ptr found;
    cv_.wait_for(lk, std::chrono::nanoseconds(waitNs), [&] {
      found = nearest(stampNs, toleranceNs);
      return found != nullptr;
    });
    if (found)
      while (!events_.empty() && events_.front() != found)
        events_.pop_front();
    return found;
  }

private:
  ExposureEvent::Ptr nearest(int64_t stampNs, int64_t toleranceNs) const {
    ExposureEvent::Ptr best;
    int64_t bestDistance = toleranceNs + 1;
    for (const auto &e : events_) {
      const int64_t d = stampNs < e->openNs    ? e->openNs - stampNs
                        : stampNs > e->closeNs ? stampNs - e->closeNs
                                               : 0;
      if (d < bestDistance) {
        bestDistance = d;
        best = e;
      }
    }
    return best;
  }

  PortPipe::InPort::Ptr port_;
  std::mutex mtx_;
  std::condition_variable cv_;
  std::deque<ExposureEvent::Ptr> events_;
};

} // namespace Motion
