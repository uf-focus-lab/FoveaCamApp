// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

// SGBM/BM disparity over an L/R pair (each left frame with the newest right).
// Matching runs at 1/matchScale; values stay in full-resolution left-frame
// pixels while the emitted map has match-scale dims. Output is CV_32F.
// spec: docs/spec/orchestration/pipes.md#stereo-pipe

#include <cmath>

#ifdef HAVE_OPENCV_XIMGPROC_WLS
#include <opencv2/ximgproc/disparity_filter.hpp>
#endif

#include "Chain.h"

namespace Arv {

/** Matcher strategy — selectable live like every other reactive param. */
enum class StereoAlgorithm { SGBM = 0, BM = 1 };

// The reactive matcher spec — validated on the NAPI thread (see
// StereoStream.cpp), applied on the brick thread (rebuilds the matcher).
// numDisparities rounded up to a multiple of 16 (min 16); blockSize forced odd
// (min 1); minDisparity any (signed).
//
// Throughput params (stereo-throughput.md): `matchScale` (1|2|4) matches at
// 1/scale resolution with the window scaled alongside (numDisparities/scale,
// minDisparity/scale) and multiplies the disparity VALUES back to full-res
// left-frame pixel units; the OUTPUT MAP is emitted at match scale. `mode`
// picks the SGBM variant (MODE_SGBM / MODE_SGBM_3WAY / MODE_HH); `algorithm`
// swaps SGBM for the faster classic StereoBM. `wls` enables the ximgproc
// WLS guided refine (needs a second right-view match — roughly doubles match
// cost; no-op on builds without opencv_contrib).
//
// DEFAULTS = the 43-stereo-throughput.ts bench winner on camera-res synthetic
// frames with the ruled ±256 window (see the bench table in the proposal's
// AS-SHIPPED note): scaled SGBM_3WAY at 1/4 — ~60 fps at quality parity.
struct StereoParams {
  int numDisparities = 128;
  int blockSize = 5;
  int minDisparity = 0;
  StereoAlgorithm algorithm = StereoAlgorithm::SGBM;
  int mode = cv::StereoSGBM::MODE_SGBM_3WAY;
  int matchScale = 4; // 1 | 2 | 4
  bool wls = false;
  double wlsLambda = 8000.0;
  double wlsSigma = 1.5;
};

class StereoStream : public PairedBrick<StereoParams> {
public:
  StereoStream(Source left, Source right, std::string name,
               const StereoParams &params)
      : PairedBrick(std::move(left), std::move(right), std::move(name),
                    "disparity", params) {}
  ~StereoStream() override {
    interrupt();
    shutdown();
  }

protected:
  void paramsChanged() override {
    matcher_.release();
#ifdef HAVE_OPENCV_XIMGPROC_WLS
    rightMatcher_.release();
    wlsFilter_.release();
#endif
  }

  bool render(const StereoParams &p, const OwnedFrame &left,
              const OwnedFrame &right, BrickOutput &out) override {
    if (!matcher_)
      matcher_ = buildMatcher(p);
    toGray(left.mat, leftGray_);
    toGray(right.mat, rightGray_);
    const int s = std::max(1, p.matchScale);
    const cv::Mat *lg = &leftGray_, *rg = &rightGray_;
    if (s > 1) {
      cv::resize(leftGray_, leftSmall_, cv::Size(), 1.0 / s, 1.0 / s,
                 cv::INTER_AREA);
      cv::resize(rightGray_, rightSmall_, cv::Size(), 1.0 / s, 1.0 / s,
                 cv::INTER_AREA);
      lg = &leftSmall_;
      rg = &rightSmall_;
    }
    matcher_->compute(*lg, *rg, disp16_); // CV_16S fixed point
    const cv::Mat *disp = &disp16_;
#ifdef HAVE_OPENCV_XIMGPROC_WLS
    if (p.wls) {
      // The guide must have the disparity map's (match-scale) dims.
      if (!rightMatcher_)
        rightMatcher_ = cv::ximgproc::createRightMatcher(matcher_);
      if (!wlsFilter_) {
        wlsFilter_ = cv::ximgproc::createDisparityWLSFilter(matcher_);
        wlsFilter_->setLambda(p.wlsLambda);
        wlsFilter_->setSigmaColor(p.wlsSigma);
      }
      rightMatcher_->compute(*rg, *lg, dispRight16_);
      wlsFilter_->filter(disp16_, *lg, dispFiltered16_, dispRight16_);
      disp = &dispFiltered16_;
    }
#endif
    disp->convertTo(dispF32_, CV_32F, static_cast<double>(s) / 16.0);
    out.mat = dispF32_;
    return true;
  }

private:
  // Build the selected matcher with the window SCALED to the match resolution
  // (numDisparities/scale rounded up to a multiple of 16, minDisparity/scale
  // floored) — values are multiplied back in process().
  static cv::Ptr<cv::StereoMatcher> buildMatcher(const StereoParams &p) {
    const int s = std::max(1, p.matchScale);
    const int nd =
        std::max(16, (((std::max(1, p.numDisparities / s)) + 15) / 16) * 16);
    // Floor division (C++ truncates toward zero) so a negative minDisparity
    // window never loses its most-negative candidates.
    const int minD = static_cast<int>(
        std::floor(static_cast<double>(p.minDisparity) / s));
    if (p.algorithm == StereoAlgorithm::BM) {
      // StereoBM: blockSize must be ODD and >= 5.
      const int bs = std::max(5, p.blockSize | 1);
      auto bm = cv::StereoBM::create(nd, bs);
      bm->setMinDisparity(minD);
      bm->setPreFilterType(cv::StereoBM::PREFILTER_XSOBEL);
      bm->setUniquenessRatio(5);
      bm->setDisp12MaxDiff(1);
      bm->setSpeckleWindowSize(50);
      bm->setSpeckleRange(2);
      return bm;
    }
    const int cn = 1; // grayscale
    const int bs = p.blockSize;
    return cv::StereoSGBM::create(
        minD, nd, bs,
        /*P1=*/8 * cn * bs * bs, /*P2=*/32 * cn * bs * bs,
        /*disp12MaxDiff=*/1, /*preFilterCap=*/0, /*uniquenessRatio=*/5,
        /*speckleWindowSize=*/50, /*speckleRange=*/2, p.mode);
  }
  static void toGray(const cv::Mat &in, cv::Mat &out) {
    if (in.channels() == 4)
      cv::cvtColor(in, out, cv::COLOR_RGBA2GRAY); // pipes are honest RGBA8
    else if (in.channels() == 3)
      cv::cvtColor(in, out, cv::COLOR_RGB2GRAY);
    else
      out = in; // already single-channel
  }
  cv::Mat leftGray_, rightGray_, leftSmall_, rightSmall_, disp16_, dispF32_;
  cv::Ptr<cv::StereoMatcher> matcher_; // rebuilt on param change
#ifdef HAVE_OPENCV_XIMGPROC_WLS
  cv::Mat dispRight16_, dispFiltered16_;
  cv::Ptr<cv::StereoMatcher> rightMatcher_;
  cv::Ptr<cv::ximgproc::DisparityWLSFilter> wlsFilter_;
#endif
};

} // namespace Arv
