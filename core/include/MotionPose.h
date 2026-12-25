// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <atomic>
#include <cstdint>
#include <functional>
#include <memory>
#include <mutex>
#include <optional>

#include "PortPipe.h"
#include "SteeringMap.h"

// A frame brick's IN port for one eye's modelled mirror pose: the motion
// stream hands the brick a view it reads at each frame's own time.
// spec: docs/spec/orchestration/pipes.md#pose-link
namespace Motion {

constexpr const char *POSE_TAG = "motion-pose";

// When a frame was exposed, as its source stamped it: the device timestamp
// (trusted host time, the end of the exposure) and the middle of the
// exposure the camera reported for it.
struct FrameTime {
  int64_t stampNs = 0, midpointNs = 0;
  // The pose at `midpointNs`, whatever window holds the frame; the command's own
  // where the mirror has no model.
  bool exact = false;
};

// The intended mirror pose of one eye at a trusted host time, and the
// steering map of the calibration in force; null when it has none.
// `hostNs` is the middle of the frame's exposure: of the firmware exposure
// window that holds the frame when `exposed`, else the frame's midpoint.
struct PoseSample {
  int64_t hostNs = 0;
  bool exposed = false;
  double controllerUs = 0;
  Vec2 volts;
  std::optional<Vec2> angles; // null for an eye without a model
  Vec2 commandVolts;
  std::optional<Vec2> commandAngles;
  double rangeVolts = 0; // of the eye's lane
  std::shared_ptr<const SteeringMap> steering;
};

// Read access to one eye of a motion stream while its link is open.
class PoseView {
public:
  using Ptr = std::shared_ptr<PoseView>;
  using Reader = std::function<std::optional<PoseSample>(const FrameTime &)>;

  explicit PoseView(Reader reader) : reader_(std::move(reader)) {}

  std::optional<PoseSample> at(const FrameTime &frame) const {
    if (!open_.load(std::memory_order_acquire))
      return std::nullopt;
    auto sample = reader_(frame);
    if (sample)
      served_.fetch_add(1, std::memory_order_relaxed);
    return sample;
  }
  void close() { open_.store(false, std::memory_order_release); }
  bool open() const { return open_.load(std::memory_order_acquire); }
  uint64_t served() const { return served_.load(std::memory_order_relaxed); }

private:
  const Reader reader_;
  std::atomic<bool> open_{true};
  mutable std::atomic<uint64_t> served_{0};
};

// The brick side: the port and the view its latest link handed over.
class PoseInbox {
public:
  using Ptr = std::shared_ptr<PoseInbox>;

  static Ptr create(std::string nodeId) {
    auto inbox = std::make_shared<PoseInbox>();
    std::weak_ptr<PoseInbox> weak = inbox;
    inbox->port_ = PortPipe::makeInPort<PoseView::Ptr>(
        std::move(nodeId), "pose", POSE_TAG, [weak](const PoseView::Ptr &view) {
          if (auto self = weak.lock()) {
            std::scoped_lock lk(self->mtx_);
            self->view_ = view;
          }
        });
    return inbox;
  }

  PortPipe::InPort::Ptr port() const { return port_; }

  // The view of the latest link, open or closed; null when never linked.
  PoseView::Ptr view() const {
    std::scoped_lock lk(mtx_);
    return view_;
  }

private:
  PortPipe::InPort::Ptr port_;
  mutable std::mutex mtx_;
  PoseView::Ptr view_;
};

} // namespace Motion
