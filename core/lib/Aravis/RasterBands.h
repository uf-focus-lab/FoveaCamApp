// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// Licensed under the MIT license.
#pragma once

#include "Pixels.h"
#include "RasterJoin.h"
#include <deque>

namespace Arv {
// Large rasters retain only the horizontal signal band from each exposure.
// The sum owns one contribution per band and one per active join. Eviction
// removes both neighboring joins before dropping the old pixels.
class RasterBands {
public:
  bool fits(cv::Size size) const {
    return total_.empty() || total_.size() == size;
  }
  void reset() { *this = RasterBands{}; }
  // `inOrder`: consecutive exposures are neighboring bands, worth a join.
  void append(const Pixels &image, size_t phase,
              const std::vector<double> &widths, bool inOrder, bool ambient,
              cv::Mat &output);

private:
  struct Strip {
    int y;
    cv::Mat signal;
    RasterJoin next;
    // Kept only during warm-up or until the next gap identifies a short tail.
    cv::Mat raw;
  };
  void join(Strip &a, const Strip &b, int sign);
  bool joined_ = true;
  void evict();
  cv::Range locate(const Pixels &image, int count, double exposure) const;
  void accumulate(Strip &strip, const Pixels &band, double exposure);
  void learnBackground(const Pixels &image, bool uneven, bool last);

  std::deque<Strip> strips_;
  cv::Mat total_, background_, second_, scaled_;
};
} // namespace Arv
