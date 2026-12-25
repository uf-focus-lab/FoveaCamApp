// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------

#include "Brick.h"
#include "StereoStream.h"

namespace Arv {

namespace {

double positive(const Graph::Value &v, const char *key, double least, double fallback) {
  const double value = v.number(key).value_or(fallback);
  if (value < least || value == 0)
    throw std::invalid_argument(std::string("stereo: `") + key + "` is too small");
  return value;
}

StereoParams paramsIn(const Graph::Value &v) {
  static const std::map<std::string, StereoAlgorithm> algorithms = {
      {"sgbm", StereoAlgorithm::SGBM}, {"bm", StereoAlgorithm::BM}};
  static const std::map<std::string, int> modes = {{"sgbm", cv::StereoSGBM::MODE_SGBM},
                                                   {"3way", cv::StereoSGBM::MODE_SGBM_3WAY},
                                                   {"hh", cv::StereoSGBM::MODE_HH}};
  StereoParams p;
  // The matcher wants a multiple of 16 disparities and an odd block.
  const auto disparities = std::lround(positive(v, "numDisparities", 1, p.numDisparities));
  p.numDisparities = static_cast<int>((disparities + 15) / 16 * 16);
  p.blockSize = static_cast<int>(std::lround(positive(v, "blockSize", 1, p.blockSize))) | 1;
  p.minDisparity = static_cast<int>(std::lround(v.number("minDisparity").value_or(p.minDisparity)));
  p.algorithm = v.oneOf("algorithm", algorithms, p.algorithm);
  p.mode = v.oneOf("mode", modes, static_cast<int>(p.mode));
  p.matchScale = static_cast<int>(v.integer("matchScale").value_or(p.matchScale));
  if (p.matchScale != 1 && p.matchScale != 2 && p.matchScale != 4)
    throw std::invalid_argument("stereo: `matchScale` must be 1, 2 or 4");
  p.wls = v.flag("wls").value_or(p.wls);
  p.wlsLambda = positive(v, "wlsLambda", 0, p.wlsLambda);
  p.wlsSigma = positive(v, "wlsSigma", 0, p.wlsSigma);
#ifndef HAVE_OPENCV_XIMGPROC_WLS
  p.wls = false; // without opencv_contrib the map stays unfiltered
#endif
  return p;
}

const Graph::Kind::Add stereo{{
    .name = "stereo",
    .ports = {{"left", Graph::PICTURES}, {"right", Graph::PICTURES}},
    .params = {{"numDisparities", "number", true},
               {"blockSize", "number", true},
               {"minDisparity", "number", true},
               {"algorithm", "\"sgbm\" | \"bm\"", true},
               {"mode", "\"sgbm\" | \"3way\" | \"hh\"", true},
               {"matchScale", "1 | 2 | 4", true},
               {"wls", "boolean", true},
               {"wlsLambda", "number", true},
               {"wlsSigma", "number", true}},
    .live = true,
    .make = [](const Graph::Build &a) -> Graph::Node::Ptr {
      return std::make_shared<StreamBrick<StereoStream>>(
          a,
          std::make_shared<StereoStream>(framesOf(a, 0), framesOf(a, 1), a.id, paramsIn(a.params)),
          std::vector<Graph::Node::Edge>{},
          [](StereoStream &s, const Graph::Value &p) { s.setParams(paramsIn(p)); });
    },
}};

} // namespace

} // namespace Arv
