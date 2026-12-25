// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------

#include "Brick.h"
#include "ScaleStream.h"

namespace Arv {

namespace {

uint32_t pixels(const Graph::Value &v, const char *key) {
  v.need(key);
  const double value = *v.number(key);
  if (value < 1)
    throw std::invalid_argument(std::string("scale: `") + key + "` must be at least 1");
  return static_cast<uint32_t>(std::lround(value));
}

ScaleParams paramsIn(const Graph::Value &v) {
  const bool ratio = v["ratio"].present(), width = v["dwidth"].present(),
             height = v["dheight"].present(), size = v["dsize"].present();
  if (ratio + width + height + size != 1)
    throw std::invalid_argument("scale: give exactly one of ratio, dwidth, dheight and dsize");
  ScaleParams p;
  if (ratio) {
    p.mode = ScaleParams::Mode::Ratio;
    p.ratio = *v.number("ratio");
    if (!(p.ratio > 0))
      throw std::invalid_argument("scale: `ratio` must be above 0");
  } else if (width) {
    p.mode = ScaleParams::Mode::DWidth;
    p.width = pixels(v, "dwidth");
  } else if (height) {
    p.mode = ScaleParams::Mode::DHeight;
    p.height = pixels(v, "dheight");
  } else {
    p.mode = ScaleParams::Mode::DSize;
    p.width = pixels(v["dsize"], "width");
    p.height = pixels(v["dsize"], "height");
  }
  return p;
}

const Graph::Kind::Add scale{{
    .name = "scale",
    .ports = {{"frame", Graph::PICTURES}},
    .params = {{"ratio", "number", true},
               {"dwidth", "number", true},
               {"dheight", "number", true},
               {"dsize", "{ width: number; height: number }", true}},
    .live = true,
    .make = [](const Graph::Build &a) -> Graph::Node::Ptr {
      return std::make_shared<StreamBrick<ScaleStream>>(
          a,
          std::make_shared<ScaleStream>(framesOf(a, 0), a.id, paramsIn(a.params), a.maxWidth(),
                                        a.maxHeight()),
          std::vector<Graph::Node::Edge>{},
          [](ScaleStream &s, const Graph::Value &p) { s.setParams(paramsIn(p)); });
    },
}};

} // namespace

} // namespace Arv
