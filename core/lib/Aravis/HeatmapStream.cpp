// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// attachBrick("heatmap", id, { inputs: [sourceId], params: { min?, max? } })

#include "Brick.h"
#include "HeatmapStream.h"

namespace Arv {

namespace {

HeatmapParams parseHeatmapParams(const Napi::Object &o) {
  HeatmapParams p;
  p.hasMin = readNumber(o, "min", p.min);
  p.hasMax = readNumber(o, "max", p.max);
  return p;
}

class HeatmapBrick : public StreamBrick<HeatmapStream> {
public:
  using StreamBrick::StreamBrick;
  void setParams(const Napi::Object &p) override {
    stream->setParams(parseHeatmapParams(p));
  }
};

} // namespace

Brick::Ptr makeHeatmapBrick(const BrickAttach &a) {
  auto stream = std::make_shared<HeatmapStream>(a.input(0), a.id,
                                                parseHeatmapParams(a.params));
  return std::make_shared<HeatmapBrick>(a.id, "heatmap",
                                        std::vector<Brick::Input>{{a.inputs[0]}},
                                        std::move(stream), a.spec);
}

} // namespace Arv
