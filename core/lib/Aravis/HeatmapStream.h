// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

// Colormaps a 1-channel source (CV_32F disparity or CV_8U) to RGBA8 TURBO.
// Each bound is fixed or, when absent, taken from that frame's min/max.
// spec: docs/spec/orchestration/pipes.md#heatmap-pipe

#include "Chain.h"

namespace Arv {

struct HeatmapParams {
  bool hasMin = false;
  bool hasMax = false;
  double min = 0.0;
  double max = 0.0;
};

class HeatmapStream : public FrameBrick<HeatmapParams> {
public:
  HeatmapStream(Source source, std::string name, const HeatmapParams &params)
      : FrameBrick(std::move(source), std::move(name), "heatmap", params) {}
  ~HeatmapStream() override {
    interrupt();
    shutdown();
  }

protected:
  bool render(const HeatmapParams &p, const OwnedFrame &in,
              BrickOutput &out) override {
    const int type = in.mat.type();
    if (type != CV_32FC1 && type != CV_8UC1)
      return false;
    double lo = p.min, hi = p.max;
    if (!p.hasMin || !p.hasMax) {
      double fmin = 0, fmax = 0;
      cv::minMaxLoc(in.mat, &fmin, &fmax);
      lo = p.hasMin ? lo : fmin;
      hi = p.hasMax ? hi : fmax;
    }
    const double span = hi - lo;
    const double scale = span > 0 ? 255.0 / span : 0.0;
    in.mat.convertTo(u8_, CV_8U, scale, -lo * scale);
    cv::applyColorMap(u8_, bgr_, cv::COLORMAP_TURBO);
    cv::cvtColor(bgr_, buf_, cv::COLOR_BGR2RGBA);
    out.mat = buf_;
    out.format = RGBA8;
    return true;
  }

private:
  cv::Mat u8_, bgr_; // brick thread only
};

} // namespace Arv
