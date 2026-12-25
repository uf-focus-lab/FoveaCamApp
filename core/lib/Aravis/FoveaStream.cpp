// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------

#include "Brick.h"
#include "FoveaStream.h"

namespace Arv {

namespace {

cv::Rect rectIn(const Graph::Value &params) {
  const auto &rect = params["rect"];
  const auto side = [&](const char *key) {
    rect.need(key);
    return static_cast<int>(*rect.number(key));
  };
  return {side("x"), side("y"), side("width"), side("height")};
}

const Graph::Kind::Add fovea{{
    .name = "fovea",
    .ports = {{"frame", Graph::PICTURES}},
    .params = {{"rect", "Rect"}},
    .live = true,
    .make = [](const Graph::Build &a) -> Graph::Node::Ptr {
      return std::make_shared<StreamBrick<FoveaStream>>(
          a,
          std::make_shared<FoveaStream>(framesOf(a, 0), a.id, rectIn(a.params), a.maxWidth(),
                                        a.maxHeight()),
          std::vector<Graph::Node::Edge>{},
          [](FoveaStream &s, const Graph::Value &p) { s.setParams(rectIn(p)); });
    },
}};

} // namespace

} // namespace Arv
