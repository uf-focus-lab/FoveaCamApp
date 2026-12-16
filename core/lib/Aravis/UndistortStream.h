// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

// Undistorts the converter's frames. INTRINSIC remaps with maps built once
// from the persisted calibration (center camera); HOMOGRAPHY warps each frame
// with the H sample nearest its trusted timestamp (mirror-steered cameras),
// passing frames through until samples arrive. The input is a bounded FIFO:
// every converted frame, in order; overload sheds at the camera edge.
// spec: docs/spec/orchestration/pipes.md#undistort-pipe

#include <atomic>
#include <thread>

#include <Vision.h>

#include "Chain.h"
#include "ParamRing.h"

namespace Arv {

class UndistortStream : public FrameBrick<NoParams> {
public:
  using Ptr = std::shared_ptr<UndistortStream>;
  static constexpr size_t kFifoCapacity = 8;

  UndistortStream(Source source, const CameraCalibration::Ptr &cal,
                  std::string name)
      : FrameBrick(std::move(source), std::move(name), "undistorted", {},
                   ChannelKind::fifo(kFifoCapacity)),
        homography_(false), ring_(2) {
    cv::initUndistortRectifyMap(cal->camera_matrix, cal->dist_coeffs, {},
                                cal->camera_matrix, cal->sensor_size, CV_32FC1,
                                map1_, map2_);
  }
  UndistortStream(Source source, size_t ringCapacity, std::string name,
                  bool transparentBorder = false)
      : FrameBrick(std::move(source), std::move(name), "undistorted", {},
                   ChannelKind::fifo(kFifoCapacity)),
        homography_(true), transparentBorder_(transparentBorder), ring_(ringCapacity) {}
  ~UndistortStream() override {
    interrupt();
    shutdown();
  }

  bool homography() const { return homography_; }
  void pushHomography(int64_t hostNs, const double *h9) {
    ring_.push(hostNs, h9);
  }
  void stall(double ms) { stallMs_.store(ms, std::memory_order_release); }

protected:
  bool render(const NoParams &, const OwnedFrame &in,
              BrickOutput &out) override {
    if (!homography_) {
      if (in.mat.size() != map1_.size())
        return false;
      cv::remap(in.mat, buf_, map1_, map2_, cv::INTER_LINEAR);
    } else if (ParamRing::Params h;
               ring_.lookup(static_cast<int64_t>(in.deviceTimestamp), h)) {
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
  const bool homography_;
  const bool transparentBorder_ = false;
  cv::Mat map1_, map2_; // built at attach, read-only after
  ParamRing ring_;      // homography history: JS writer, brick-thread reader
  std::atomic<double> stallMs_{0};
};

} // namespace Arv
