// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <algorithm>
#include <condition_variable>
#include <deque>
#include <functional>
#include <iterator>
#include <memory>
#include <mutex>
#include <vector>

#include "MotionJournal.h"
#include "MotionRecords.h"
#include "MotionStream.h"

namespace Motion {

// What the planner has to act on: calls, link inputs, and what the controller
// answered.
struct Stream::Inbox {
  // `input` names the meter input it counts; a later input of the same
  // nonzero `key` may supersede it.
  struct Item {
    std::function<void(Planner &)> command;
    const char *input = nullptr;
    uint64_t key = 0;
  };
  std::mutex mtx;
  std::condition_variable cv;
  std::deque<Item> queue;
  bool stopping = false;
  bool closed = false;

  void post(std::function<void(Planner &)> command, const char *input = nullptr, uint64_t key = 0) {
    {
      std::scoped_lock lk(mtx);
      if (closed)
        return;
      queue.push_back({std::move(command), input, key});
    }
    cv.notify_one();
  }

  // Takes what the controller sent, which waits behind no input.
  std::deque<Item> replies() {
    std::scoped_lock lk(mtx);
    const auto first = std::stable_partition(queue.begin(), queue.end(),
                                             [](const Item &i) { return i.input != nullptr; });
    std::deque<Item> taken(std::make_move_iterator(first), std::make_move_iterator(queue.end()));
    queue.erase(first, queue.end());
    return taken;
  }
};

// The planner's requests to the controller. It holds no state: what becomes of
// a request is posted to the inbox, with when it was sent and answered.
// See docs/spec/orchestration/motion-stream.md#delivery
struct Stream::Delivery {
  const Controller::Link::Ptr link;
  HostClock &host;
  const std::shared_ptr<Inbox> inbox;

  void segments(int lane, SegmentPacket packet) const;
  void triggers(uint32_t firstId, const std::vector<Trigger> &chunk, bool resent) const;
  void halt() const;
  void state(int64_t askedNs) const;
};

} // namespace Motion
