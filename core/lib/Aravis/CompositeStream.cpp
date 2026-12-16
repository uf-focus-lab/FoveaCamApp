// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// attachBrick("composite", id, { inputs: [leftId, rightId], params })
//   params = { mode?: "anaglyph" | "difference", style?: "RB"|"RC"|"BR"|"CR" }

#include "Brick.h"
#include "CompositeStream.h"

namespace Arv {

static CompositeParams parseCompositeParams(const Napi::Object &o) {
  CompositeParams p;
  if (o.Has("mode") && !o.Get("mode").IsUndefined()) {
    if (!o.Get("mode").IsString())
      throw std::invalid_argument("composite params: `mode` must be a string");
    const std::string mode = o.Get("mode").As<Napi::String>().Utf8Value();
    if (mode == "anaglyph")
      p.mode = CompositeMode::Anaglyph;
    else if (mode == "difference")
      p.mode = CompositeMode::Difference;
    else
      throw std::invalid_argument(
          "composite params: `mode` must be \"anaglyph\" or \"difference\"");
  }
  if (o.Has("style") && !o.Get("style").IsUndefined()) {
    if (!o.Get("style").IsString())
      throw std::invalid_argument("composite params: `style` must be a string");
    const std::string style = o.Get("style").As<Napi::String>().Utf8Value();
    if (style == "RB")
      p.style = AnaglyphStyle::RB;
    else if (style == "RC")
      p.style = AnaglyphStyle::RC;
    else if (style == "BR")
      p.style = AnaglyphStyle::BR;
    else if (style == "CR")
      p.style = AnaglyphStyle::CR;
    else
      throw std::invalid_argument(
          "composite params: `style` must be one of \"RB\", \"RC\", \"BR\", "
          "\"CR\"");
  }
  return p;
}

// ---- per-pipe registry (NAPI-thread only; mutex is defensive) -------------
namespace {

class CompositeBrick : public StreamBrick<CompositeStream> {
public:
  using StreamBrick::StreamBrick;
  void setParams(const Napi::Object &p) override {
    stream->setParams(parseCompositeParams(p));
  }
};

} // namespace

Brick::Ptr makeCompositeBrick(const BrickAttach &a) {
  auto stream = std::make_shared<CompositeStream>(
      a.input(0), a.input(1), a.id, parseCompositeParams(a.params));
  return std::make_shared<CompositeBrick>(
      a.id, "composite",
      std::vector<Brick::Input>{{a.inputs[0], "left"}, {a.inputs[1], "right"}},
      std::move(stream), a.spec);
}

} // namespace Arv
