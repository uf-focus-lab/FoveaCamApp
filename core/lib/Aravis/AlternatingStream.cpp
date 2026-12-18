// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// Licensed under the MIT license.
#include <napi-helper.h>

#include "AlternatingStream.h"
#include "Brick.h"

namespace Arv {

Brick::Ptr makeAlternatingBrick(const BrickAttach &a) {
  const auto periodNs = convert<int64_t>(a.params.Get("periodNs"));
  if (periodNs <= 0)
    throw std::invalid_argument("alternating: positive periodNs required");
  auto stream = std::make_shared<AlternatingStream>(a.input(0), a.id,
                                                     periodNs);
  return std::make_shared<StreamBrick<AlternatingStream>>(
      a.id, "alternating", std::vector<Brick::Input>{{a.inputs.at(0)}},
      std::move(stream), a.spec);
}

} // namespace Arv
