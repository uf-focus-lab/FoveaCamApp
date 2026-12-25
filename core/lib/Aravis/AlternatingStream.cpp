// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// Licensed under the MIT license.

#include "AlternatingStream.h"
#include "Brick.h"

namespace Arv {

namespace {

const Graph::Kind::Add alternating{{
    .name = "alternating",
    .ports = {{"frame", {"RGBA8"}}},
    .params = {{"periodNs", "bigint"}},
    .make = [](const Graph::Build &a) -> Graph::Node::Ptr {
      const auto period = *a.params.integer("periodNs");
      if (period <= 0)
        throw std::invalid_argument("alternating: `periodNs` must be above 0");
      return std::make_shared<StreamBrick<AlternatingStream>>(
          a, std::make_shared<AlternatingStream>(framesOf(a, 0), a.id, period));
    },
}};

} // namespace

} // namespace Arv
