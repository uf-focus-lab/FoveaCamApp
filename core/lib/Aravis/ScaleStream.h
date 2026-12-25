// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

// Resizes its source frame by exactly one of { ratio | dwidth | dheight |
// dsize }, recomputed per frame from the active input dims and clamped to the
// ring footprint. INTER_AREA shrinks, INTER_LINEAR grows. The source crop
// origin is forwarded unscaled. spec: docs/spec/orchestration/pipes.md#scale-pipe

#include <cmath>

#include "Chain.h"

namespace Arv {

struct ScaleParams {
  enum class Mode { Ratio, DWidth, DHeight, DSize } mode = Mode::Ratio;
  double ratio = 1.0; // Mode::Ratio
  uint32_t width = 0; // Mode::DWidth / Mode::DSize
  uint32_t height = 0; // Mode::DHeight / Mode::DSize

  // Output dims for an input of (iw, ih). Never returns a zero dim (clamped to
  // ≥1). Aspect preserved for the single-axis modes (rounded to nearest int).
  cv::Size compute(int iw, int ih) const {
    if (iw <= 0 || ih <= 0)
      return {0, 0};
    int ow = iw, oh = ih;
    switch (mode) {
    case Mode::Ratio:
      ow = static_cast<int>(std::lround(iw * ratio));
      oh = static_cast<int>(std::lround(ih * ratio));
      break;
    case Mode::DWidth:
      ow = static_cast<int>(width);
      oh = static_cast<int>(std::lround(static_cast<double>(ih) * width / iw));
      break;
    case Mode::DHeight:
      oh = static_cast<int>(height);
      ow = static_cast<int>(std::lround(static_cast<double>(iw) * height / ih));
      break;
    case Mode::DSize:
      ow = static_cast<int>(width);
      oh = static_cast<int>(height);
      break;
    }
    return {std::max(1, ow), std::max(1, oh)};
  }
};

class ScaleStream : public FrameBrick<ScaleParams> {
public:
  ScaleStream(Source source, std::string name, const ScaleParams &params,
              uint32_t maxW, uint32_t maxH)
      : FrameBrick(std::move(source), std::move(name), "scale", params),
        maxW_(static_cast<int>(maxW)), maxH_(static_cast<int>(maxH)) {}
  ~ScaleStream() override {
    interrupt();
    shutdown();
  }

protected:
  bool render(const ScaleParams &params, const OwnedFrame &in,
              BrickOutput &out) override {
    const int iw = in.mat.cols(), ih = in.mat.rows();
    cv::Size size = params.compute(iw, ih);
    size.width = std::min(size.width, maxW_);
    size.height = std::min(size.height, maxH_);
    if (size.width <= 0 || size.height <= 0)
      return false;
    const int interp = (size.width < iw || size.height < ih) ? cv::INTER_AREA
                                                             : cv::INTER_LINEAR;
    cv::resize(in.mat, buf_, size, 0, 0, interp);
    out.mat = buf_;
    return true;
  }

private:
  const int maxW_, maxH_;
};

} // namespace Arv
