// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
#pragma once

#include <opencv2/imgproc.hpp>

namespace Vision {

// Contrast floor, in source units, below which a needle cannot be correlated:
// TM_CCOEFF_NORMED divides by its standard deviation.
inline constexpr double kFeaturelessStddev = 1.0;

inline bool isFeatureless(cv::InputArray patch) {
  cv::Scalar mean, stddev;
  cv::meanStdDev(patch, mean, stddev);
  for (int c = 0; c < patch.channels(); ++c)
    if (stddev[c] >= kFeaturelessStddev)
      return false;
  return true;
}

// TM_CCOEFF_NORMED that scores a featureless needle 0 everywhere (OpenCV
// scores it a perfect 1 at the origin).
inline void matchNormalized(cv::InputArray haystack, cv::InputArray needle,
                            cv::Mat &result) {
  if (!isFeatureless(needle)) {
    cv::matchTemplate(haystack, needle, result, cv::TM_CCOEFF_NORMED);
    return;
  }
  const cv::Size h = haystack.size(), n = needle.size();
  result.create(h.height - n.height + 1, h.width - n.width + 1, CV_32FC1);
  result.setTo(0);
}

} // namespace Vision
