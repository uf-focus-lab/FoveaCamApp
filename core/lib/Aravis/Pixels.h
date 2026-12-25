// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

// A picture that can only be read: neither a cv::Mat nor an output argument of
// an OpenCV call can be obtained from it, so a consumer that wants to change
// pixels has to copy them first.
// spec: docs/spec/orchestration/core-frame-bricks.md#owned-frame

#include <type_traits>

#include <opencv2/core.hpp>

namespace Arv {

class Pixels {
public:
  Pixels() = default;
  Pixels(cv::Mat mat) : mat_(std::move(mat)) {}

  int cols() const { return mat_.cols; }
  int rows() const { return mat_.rows; }
  int type() const { return mat_.type(); }
  int channels() const { return mat_.channels(); }
  cv::Size size() const { return mat_.size(); }
  size_t total() const { return mat_.total(); }
  size_t elemSize() const { return mat_.elemSize(); }
  size_t elemSize1() const { return mat_.elemSize1(); }
  size_t step() const { return mat_.step; }
  size_t bytes() const { return mat_.total() * mat_.elemSize(); }
  bool empty() const { return mat_.empty(); }
  const uchar *data() const { return mat_.data; }
  template <typename T> const T *ptr(int row) const { return mat_.ptr<T>(row); }

  Pixels operator()(const cv::Rect &rect) const { return mat_(rect); }
  Pixels rowRange(const cv::Range &rows) const { return mat_.rowRange(rows); }
  Pixels clone() const { return mat_.clone(); }
  void copyTo(cv::OutputArray out) const { mat_.copyTo(out); }
  void convertTo(cv::OutputArray out, int type, double alpha = 1, double beta = 0) const {
    mat_.convertTo(out, type, alpha, beta);
  }
  operator cv::_InputArray() const { return mat_; }

private:
  cv::Mat mat_;
};

static_assert(std::is_convertible_v<const Pixels &, cv::_InputArray>);
static_assert(!std::is_constructible_v<cv::Mat, const Pixels &>);
static_assert(!std::is_convertible_v<Pixels &, cv::_OutputArray>);
static_assert(!std::is_convertible_v<Pixels &, cv::_InputOutputArray>);

} // namespace Arv
