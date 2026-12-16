// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// attachBrick("scale", id, { inputs: [sourceId], params })
//   params = exactly one of { ratio } | { dwidth } | { dheight } | { dsize }

#include <napi-helper.h>

#include "Brick.h"
#include "ScaleStream.h"

namespace Arv {

static ScaleParams parseScaleParams(const Napi::Object &o) {
  const bool hasRatio = o.Has("ratio") && !o.Get("ratio").IsUndefined();
  const bool hasDw = o.Has("dwidth") && !o.Get("dwidth").IsUndefined();
  const bool hasDh = o.Has("dheight") && !o.Get("dheight").IsUndefined();
  const bool hasDs = o.Has("dsize") && !o.Get("dsize").IsUndefined();
  const int n = int(hasRatio) + int(hasDw) + int(hasDh) + int(hasDs);
  if (n != 1)
    throw std::invalid_argument(
        "scale params: provide EXACTLY one of {ratio}|{dwidth}|{dheight}|"
        "{dsize:{width,height}} (got " + std::to_string(n) + ")");
  ScaleParams p;
  if (hasRatio) {
    p.mode = ScaleParams::Mode::Ratio;
    p.ratio = o.Get("ratio").As<Napi::Number>().DoubleValue();
    if (!(p.ratio > 0) || !std::isfinite(p.ratio))
      throw std::invalid_argument("scale params: `ratio` must be > 0");
  } else if (hasDw) {
    p.mode = ScaleParams::Mode::DWidth;
    const double w = o.Get("dwidth").As<Napi::Number>().DoubleValue();
    if (!(w >= 1) || !std::isfinite(w))
      throw std::invalid_argument("scale params: `dwidth` must be >= 1");
    p.width = static_cast<uint32_t>(std::lround(w));
  } else if (hasDh) {
    p.mode = ScaleParams::Mode::DHeight;
    const double h = o.Get("dheight").As<Napi::Number>().DoubleValue();
    if (!(h >= 1) || !std::isfinite(h))
      throw std::invalid_argument("scale params: `dheight` must be >= 1");
    p.height = static_cast<uint32_t>(std::lround(h));
  } else {
    if (!o.Get("dsize").IsObject())
      throw std::invalid_argument("scale params: `dsize` must be {width,height}");
    p.mode = ScaleParams::Mode::DSize;
    const auto ds = o.Get("dsize").As<Napi::Object>();
    const double w = ds.Has("width") ? ds.Get("width").As<Napi::Number>().DoubleValue() : 0;
    const double h = ds.Has("height") ? ds.Get("height").As<Napi::Number>().DoubleValue() : 0;
    if (!(w >= 1) || !(h >= 1) || !std::isfinite(w) || !std::isfinite(h))
      throw std::invalid_argument(
          "scale params: `dsize.width`/`dsize.height` must be >= 1");
    p.width = static_cast<uint32_t>(std::lround(w));
    p.height = static_cast<uint32_t>(std::lround(h));
  }
  return p;
}

namespace {

class ScaleBrick : public StreamBrick<ScaleStream> {
public:
  using StreamBrick::StreamBrick;
  void setParams(const Napi::Object &p) override {
    stream->setParams(parseScaleParams(p));
  }
};

} // namespace

Brick::Ptr makeScaleBrick(const BrickAttach &a) {
  auto stream = std::make_shared<ScaleStream>(
      a.input(0), a.id, parseScaleParams(a.params), a.maxWidth(), a.maxHeight());
  return std::make_shared<ScaleBrick>(a.id, "scale",
                                      std::vector<Brick::Input>{{a.inputs[0]}},
                                      std::move(stream), a.spec);
}

} // namespace Arv
