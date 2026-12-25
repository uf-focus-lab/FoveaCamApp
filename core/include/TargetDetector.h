// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

// Names and centers of the calibration target's dots in one raw frame: the port
// of scripts/target-detect.py, which test/target-detector.cpp holds it to.
// spec: docs/spec/orchestration/core-frame-bricks.md#target

#include <array>
#include <optional>
#include <string>
#include <utility>
#include <vector>

#include <opencv2/core.hpp>

namespace Target {

using Quad = std::array<cv::Point2d, 4>;

// A layoutTarget() of app/lib/target-pattern.ts, in display pixels.
struct Layout {
  double dot = 0, cell = 0, module = 0; // dot diameter, lattice pitch, marker module
  std::vector<int> ids; // of the dots
  std::vector<cv::Point2d> uv;
  std::vector<std::pair<int, cv::Point2d>> markers; // id, center

  const cv::Point2d *marker(int id) const;
  Quad corners(const cv::Point2d &center) const;
};

// The pixels that carry the pattern: all, or a Bayer mosaic's greens.
enum class Greens { All, OddSum, EvenSum }; // parity of x + y

struct Options {
  Greens greens = Greens::All;
  double full = 255;      // the saturated value
  double markerScale = 1; // image scale of the marker search
};

struct Marker {
  int id;
  Quad corners;
};

struct Dot {
  int id;
  cv::Point2d center; // centroid of the imaged disc, px
  cv::Point2d shift;  // `center` minus the image of the disc's own center
  double sigma;       // px per axis, from the background's noise
  double peak;        // above the background, of full scale
};

struct Detection {
  std::string fault; // empty, or a name from the spec
  std::optional<int> revision;
  std::optional<cv::Point2d> middle; // display point at the frame's center
  std::vector<Marker> markers;
  std::vector<int> misread;
  std::vector<Dot> dots;
  int predicted = 0, missing = 0, saturated = 0, misshapen = 0;
};

// `raw`: one channel, 8 or 16 bit. Pixel (0, 0) has its center at (0, 0).
Detection detect(const cv::Mat &raw, const Layout &layout, const Options &options);

} // namespace Target
