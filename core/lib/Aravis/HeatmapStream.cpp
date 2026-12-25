// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------

#include "Brick.h"
#include "HeatmapStream.h"

namespace Arv {

namespace {

HeatmapParams paramsIn(const Graph::Value &v) {
  HeatmapParams p;
  const auto min = v.number("min"), max = v.number("max");
  p.hasMin = min.has_value();
  p.hasMax = max.has_value();
  p.min = min.value_or(p.min);
  p.max = max.value_or(p.max);
  return p;
}

const Graph::Kind::Add heatmap{{
    .name = "heatmap",
    .ports = {{"frame", {"Disparity32F", "Mono8"}}},
    .params = {{"min", "number", true}, {"max", "number", true}},
    .live = true,
    .make = [](const Graph::Build &a) -> Graph::Node::Ptr {
      return std::make_shared<StreamBrick<HeatmapStream>>(
          a, std::make_shared<HeatmapStream>(framesOf(a, 0), a.id, paramsIn(a.params)),
          std::vector<Graph::Node::Edge>{},
          [](HeatmapStream &s, const Graph::Value &p) { s.setParams(paramsIn(p)); });
    },
}};

} // namespace

} // namespace Arv
