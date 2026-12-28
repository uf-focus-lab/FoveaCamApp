// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <algorithm>
#include <atomic>
#include <cstdint>
#include <deque>
#include <functional>
#include <memory>
#include <mutex>
#include <optional>
#include <utility>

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

// The recent exposure windows of one camera. A frame was exposed in the window
// nearest to its stamp, unless that is more than `mostNs` away.
class ExposureWindows {
public:
  static constexpr size_t KEPT = 64;
  struct Window {
    int64_t openNs, closeNs;
  };
  explicit ExposureWindows(int64_t mostNs) : mostNs_(mostNs) {}

  void add(Window w) {
    if (windows_.size() == KEPT)
      windows_.pop_front();
    windows_.push_back(w);
  }
  // The middle of the exposure behind `frame`, and whether a window gave it.
  std::pair<int64_t, bool> midpoint(const FrameTime &frame) const {
    if (frame.exact)
      return {frame.midpointNs, false};
    const Window *best = nullptr;
    int64_t bestDistance = mostNs_ + 1;
    for (const Window &w : windows_) {
      const int64_t d = std::max<int64_t>({0, w.openNs - frame.stampNs, frame.stampNs - w.closeNs});
      if (d < bestDistance) {
        bestDistance = d;
        best = &w;
      }
    }
    if (!best)
      return {frame.midpointNs, false};
    return {best->openNs + (best->closeNs - best->openNs) / 2, true};
  }

private:
  const int64_t mostNs_;
  std::deque<Window> windows_;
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
