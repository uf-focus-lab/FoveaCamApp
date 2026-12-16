// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// attachBrick("fovea", id, { inputs: [sourceId], params: { rect } })
// setBrickParams(id, { rect }) steers the crop from the next frame.

#include <napi-helper.h>

#include "Brick.h"
#include "FoveaStream.h"

namespace Arv {

namespace {

class FoveaBrick : public StreamBrick<FoveaStream> {
public:
  using StreamBrick::StreamBrick;
  void setParams(const Napi::Object &p) override {
    stream->setParams(convert<cv::Rect>(p.Get("rect")));
  }
};

} // namespace

Brick::Ptr makeFoveaBrick(const BrickAttach &a) {
  auto stream = std::make_shared<FoveaStream>(
      a.input(0), a.id, convert<cv::Rect>(a.params.Get("rect")), a.maxWidth(),
      a.maxHeight());
  return std::make_shared<FoveaBrick>(a.id, "fovea",
                                      std::vector<Brick::Input>{{a.inputs[0]}},
                                      std::move(stream), a.spec);
}

} // namespace Arv
