// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------

#include "Brick.h"
#include "CompositeStream.h"

namespace Arv {

namespace {

CompositeParams paramsIn(const Graph::Value &v) {
  static const std::map<std::string, CompositeMode> modes = {
      {"anaglyph", CompositeMode::Anaglyph}, {"difference", CompositeMode::Difference}};
  static const std::map<std::string, AnaglyphStyle> styles = {{"RB", AnaglyphStyle::RB},
                                                              {"RC", AnaglyphStyle::RC},
                                                              {"BR", AnaglyphStyle::BR},
                                                              {"CR", AnaglyphStyle::CR}};
  CompositeParams p;
  p.mode = v.oneOf("mode", modes, p.mode);
  p.style = v.oneOf("style", styles, p.style);
  return p;
}

const Graph::Kind::Add composite{{
    .name = "composite",
    .ports = {{"left", {"RGBA8"}}, {"right", {"RGBA8"}}},
    .params = {{"mode", "\"anaglyph\" | \"difference\"", true},
               {"style", "\"RB\" | \"RC\" | \"BR\" | \"CR\"", true}},
    .live = true,
    .make = [](const Graph::Build &a) -> Graph::Node::Ptr {
      return std::make_shared<StreamBrick<CompositeStream>>(
          a,
          std::make_shared<CompositeStream>(framesOf(a, 0), framesOf(a, 1), a.id,
                                            paramsIn(a.params)),
          std::vector<Graph::Node::Edge>{},
          [](CompositeStream &s, const Graph::Value &p) { s.setParams(paramsIn(p)); });
    },
}};

} // namespace

} // namespace Arv
