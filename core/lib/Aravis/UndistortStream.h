// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

// Undistorts the converter's frames. INTRINSIC remaps with maps built once
// from the persisted calibration (center camera); HOMOGRAPHY warps each frame
// (mirror-steered cameras) with H of the linked mirror pose at the frame's
// trusted timestamp, or without a pose link with the pushed H sample nearest
// it, and passes frames through when neither gives one. The input is a
// bounded FIFO: every converted frame, in order; overload sheds at the camera
// edge.
// spec: docs/spec/orchestration/pipes.md#undistort-pipe

#include <algorithm>
#include <atomic>
#include <cmath>
#include <deque>
#include <mutex>
#include <optional>
#include <thread>
#include <vector>

#include <Crew.h>
#include <MotionPose.h>
#include <Vision.h>

#include "Chain.h"
#include "ParamRing.h"

namespace Arv {

/** The calibration a node's params carry; throws naming what is missing. */
CameraCalibration::Ptr calibrationIn(const Graph::Value &v);

class UndistortStream : public FrameBrick<NoParams> {
public:
  using Ptr = std::shared_ptr<UndistortStream>;
  static constexpr size_t kFifoCapacity = 8;

  UndistortStream(Source source, const CameraCalibration::Ptr &cal,
                  std::string name)
      : FrameBrick(std::move(source), name, "undistorted", {},
                   ChannelKind::fifo(kFifoCapacity)),
        homography_(false), ring_(2), crew_(std::move(name)) {
    cv::initUndistortRectifyMap(cal->camera_matrix, cal->dist_coeffs, {},
                                cal->camera_matrix, cal->sensor_size, CV_32FC1,
                                map1_, map2_);
  }
  UndistortStream(Source source, size_t ringCapacity, std::string name,
                  bool transparentBorder = false)
      : FrameBrick(std::move(source), name, "undistorted", {},
                   ChannelKind::fifo(kFifoCapacity)),
        homography_(true), transparentBorder_(transparentBorder), ring_(ringCapacity),
        crew_(name), pose_(Motion::PoseInbox::create(std::move(name))) {}
  ~UndistortStream() override {
    interrupt();
    shutdown();
  }

  bool homography() const { return homography_; }
  void pushHomography(int64_t hostNs, const double *h9) {
    ring_.push(hostNs, h9);
  }
  void stall(double ms) { stallMs_.store(ms, std::memory_order_release); }

  std::shared_ptr<PortPipe::InPort> inPort(const std::string &name) const {
    return homography_ && name == "pose" ? pose_->port() : nullptr;
  }

  // Test only: the homography each frame got, the last `capacity` frames.
  enum class HSource : uint8_t { None, Pose, Ring };
  struct Applied {
    int64_t stampNs = 0, hostNs = 0;
    bool exposed = false;
    HSource source = HSource::None;
    std::optional<Motion::PoseSample> pose;
    Motion::Homography h{};
  };
  void trace(size_t capacity) {
    std::scoped_lock lk(traceMtx_);
    traceCapacity_ = capacity;
    applied_.clear();
  }
  std::vector<Applied> takeTrace() {
    std::scoped_lock lk(traceMtx_);
    std::vector<Applied> out(applied_.begin(), applied_.end());
    applied_.clear();
    return out;
  }

protected:
  bool render(const NoParams &, const OwnedFrame &in,
              BrickOutput &out) override {
    if (!homography_) {
      if (in.mat.size() != map1_.size())
        return false;
      buf_.create(in.mat.size(), in.mat.type());
      crew_.bands(buf_.rows, [&](int from, int to) {
        cv::Mat band = buf_.rowRange(from, to);
        cv::remap(in.mat, band, map1_.rowRange(from, to), map2_.rowRange(from, to), cv::INTER_LINEAR);
      });
    } else if (Motion::Homography h; homographyOf(in, h)) {
      const cv::Mat H(3, 3, CV_64F, h.data());
      if (transparentBorder_) {
        // Match Vision.wrapPerspective: pixels the warp skips remain zero.
        buf_.create(in.mat.size(), in.mat.type());
        buf_.setTo(cv::Scalar::all(0));
      }
      cv::warpPerspective(in.mat, buf_, H, in.mat.size(), cv::INTER_LINEAR,
                          transparentBorder_ ? cv::BORDER_TRANSPARENT
                                             : cv::BORDER_CONSTANT);
    } else {
      in.mat.copyTo(buf_);
    }
    if (const double s = stallMs_.load(std::memory_order_acquire); s > 0)
      std::this_thread::sleep_for(std::chrono::duration<double, std::milli>(s));
    out.mat = buf_;
    return true;
  }

private:
  // Linked: H of the mirror pose at the middle of the frame's exposure, none
  // without a pose or a steering map. Unlinked: the pushed sample nearest it.
  bool homographyOf(const OwnedFrame &in, Motion::Homography &h) {
    const Motion::FrameTime frame{static_cast<int64_t>(in.deviceTimestamp),
                                  static_cast<int64_t>(in.exposureMidpoint())};
    Applied a{frame.stampNs, frame.midpointNs};
    if (const auto view = pose_->view()) {
      a.pose = view->at(frame);
      if (a.pose) {
        a.hostNs = a.pose->hostNs;
        a.exposed = a.pose->exposed;
      }
      if (a.pose && a.pose->steering) {
        h = a.pose->steering->homography(a.pose->volts);
        if (std::all_of(h.begin(), h.end(), [](double v) { return std::isfinite(v); }))
          a.source = HSource::Pose;
      }
    } else if (ring_.lookup(frame.midpointNs, h)) {
      a.source = HSource::Ring;
    }
    const bool found = a.source != HSource::None;
    if (found)
      a.h = h;
    record(std::move(a));
    return found;
  }

  void record(Applied a) {
    std::scoped_lock lk(traceMtx_);
    if (!traceCapacity_)
      return;
    if (applied_.size() == traceCapacity_)
      applied_.pop_front();
    applied_.push_back(std::move(a));
  }

  const bool homography_;
  const bool transparentBorder_ = false;
  cv::Mat map1_, map2_; // built at attach, read-only after
  ParamRing ring_;      // homography history: JS writer, brick-thread reader
  Crew crew_;
  const Motion::PoseInbox::Ptr pose_ = Motion::PoseInbox::create("");
  std::atomic<double> stallMs_{0};
  std::mutex traceMtx_;
  size_t traceCapacity_ = 0;
  std::deque<Applied> applied_;
};

} // namespace Arv
