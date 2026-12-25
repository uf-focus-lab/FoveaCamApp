// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

// A live-steerable ROI copy of its source (an undistort, convert or scale
// pipe). The rect is clamped to the ring's max footprint and the frame; each
// frame carries its crop origin in source coordinates.
// spec: docs/spec/orchestration/pipes.md#slice-pipe

#include "Chain.h"

namespace Arv {

class FoveaStream : public FrameBrick<cv::Rect> {
public:
  FoveaStream(Source source, std::string name, const cv::Rect &rect,
              uint32_t maxW, uint32_t maxH)
      : FrameBrick(std::move(source), std::move(name), "fovea", rect),
        maxW_(static_cast<int>(maxW)), maxH_(static_cast<int>(maxH)) {}
  ~FoveaStream() override {
    interrupt();
    shutdown();
  }

protected:
  bool render(const cv::Rect &rect, const OwnedFrame &in,
              BrickOutput &out) override {
    cv::Rect r(std::max(rect.x, 0), std::max(rect.y, 0),
               std::min(rect.width, maxW_), std::min(rect.height, maxH_));
    r &= cv::Rect(0, 0, in.mat.cols(), in.mat.rows());
    if (r.empty())
      return false;
    in.mat(r).copyTo(buf_);
    out.mat = buf_;
    out.originX = static_cast<uint32_t>(r.x);
    out.originY = static_cast<uint32_t>(r.y);
    return true;
  }

private:
  const int maxW_, maxH_;
};

} // namespace Arv
