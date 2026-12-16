// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// attachBrick("stereo", id, { inputs: [leftId, rightId], params })

#include "Brick.h"
#include "StereoStream.h"

namespace Arv {

// ---- params parse + validate (NAPI thread) --------------------------------
// numDisparities rounded UP to a multiple of 16 (min 16, default 128);
// blockSize forced odd (min 1, default 5); minDisparity default 0 (any signed
// value — sgbm-signed-range.md). Throughput params (stereo-throughput.md):
// algorithm "sgbm"|"bm"; mode "sgbm"|"3way"|"hh" (SGBM only); matchScale
// 1|2|4; wls boolean (+ wlsLambda/wlsSigma). Defaults live in StereoParams.
static StereoParams parseStereoParams(const Napi::Object &o) {
  StereoParams p;
  if (o.Has("numDisparities") && !o.Get("numDisparities").IsUndefined()) {
    const double v = o.Get("numDisparities").As<Napi::Number>().DoubleValue();
    if (!(v >= 1) || !std::isfinite(v))
      throw std::invalid_argument("stereo params: `numDisparities` must be >= 1");
    int n = static_cast<int>(std::lround(v));
    n = ((n + 15) / 16) * 16; // round UP to a multiple of 16
    p.numDisparities = std::max(16, n);
  }
  if (o.Has("blockSize") && !o.Get("blockSize").IsUndefined()) {
    const double v = o.Get("blockSize").As<Napi::Number>().DoubleValue();
    if (!(v >= 1) || !std::isfinite(v))
      throw std::invalid_argument("stereo params: `blockSize` must be >= 1");
    int b = static_cast<int>(std::lround(v));
    if ((b & 1) == 0)
      b += 1; // force odd
    p.blockSize = std::max(1, b);
  }
  if (o.Has("minDisparity") && !o.Get("minDisparity").IsUndefined()) {
    const double v = o.Get("minDisparity").As<Napi::Number>().DoubleValue();
    if (!std::isfinite(v))
      throw std::invalid_argument("stereo params: `minDisparity` must be finite");
    p.minDisparity = static_cast<int>(std::lround(v));
  }
  if (o.Has("algorithm") && !o.Get("algorithm").IsUndefined()) {
    const auto v = o.Get("algorithm").As<Napi::String>().Utf8Value();
    if (v == "sgbm")
      p.algorithm = StereoAlgorithm::SGBM;
    else if (v == "bm")
      p.algorithm = StereoAlgorithm::BM;
    else
      throw std::invalid_argument(
          "stereo params: `algorithm` must be \"sgbm\" or \"bm\"");
  }
  if (o.Has("mode") && !o.Get("mode").IsUndefined()) {
    const auto v = o.Get("mode").As<Napi::String>().Utf8Value();
    if (v == "sgbm")
      p.mode = cv::StereoSGBM::MODE_SGBM;
    else if (v == "3way")
      p.mode = cv::StereoSGBM::MODE_SGBM_3WAY;
    else if (v == "hh")
      p.mode = cv::StereoSGBM::MODE_HH;
    else
      throw std::invalid_argument(
          "stereo params: `mode` must be \"sgbm\", \"3way\" or \"hh\"");
  }
  if (o.Has("matchScale") && !o.Get("matchScale").IsUndefined()) {
    const double v = o.Get("matchScale").As<Napi::Number>().DoubleValue();
    const int s = static_cast<int>(std::lround(v));
    if (!(s == 1 || s == 2 || s == 4))
      throw std::invalid_argument("stereo params: `matchScale` must be 1, 2 or 4");
    p.matchScale = s;
  }
  if (o.Has("wls") && !o.Get("wls").IsUndefined())
    p.wls = o.Get("wls").ToBoolean().Value();
  if (o.Has("wlsLambda") && !o.Get("wlsLambda").IsUndefined()) {
    const double v = o.Get("wlsLambda").As<Napi::Number>().DoubleValue();
    if (!(v > 0) || !std::isfinite(v))
      throw std::invalid_argument("stereo params: `wlsLambda` must be > 0");
    p.wlsLambda = v;
  }
  if (o.Has("wlsSigma") && !o.Get("wlsSigma").IsUndefined()) {
    const double v = o.Get("wlsSigma").As<Napi::Number>().DoubleValue();
    if (!(v > 0) || !std::isfinite(v))
      throw std::invalid_argument("stereo params: `wlsSigma` must be > 0");
    p.wlsSigma = v;
  }
#ifndef HAVE_OPENCV_XIMGPROC_WLS
  // Portability: a build without opencv_contrib
  // (ximgproc) accepts `wls` but degrades it to the unfiltered map.
  p.wls = false;
#endif
  return p;
}

namespace {

class StereoBrick : public StreamBrick<StereoStream> {
public:
  using StreamBrick::StreamBrick;
  void setParams(const Napi::Object &p) override {
    stream->setParams(parseStereoParams(p));
  }
};

} // namespace

Brick::Ptr makeStereoBrick(const BrickAttach &a) {
  auto stream = std::make_shared<StereoStream>(a.input(0), a.input(1), a.id,
                                               parseStereoParams(a.params));
  return std::make_shared<StereoBrick>(
      a.id, "stereo",
      std::vector<Brick::Input>{{a.inputs[0], "left"}, {a.inputs[1], "right"}},
      std::move(stream), a.spec);
}

} // namespace Arv
