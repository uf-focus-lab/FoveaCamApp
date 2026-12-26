// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
#pragma once

// Where one picture was found in another.

#include <optional>

#include <opencv2/core.hpp>
#include <pointer.h>

constexpr const char *MATCH_TAG = "match";

struct MatchResult : Shared<MatchResult> {
  cv::Rect rect;    // in the haystack's own pixels
  double score = 0; // -1 to 1; 0 for a needle without texture
  std::optional<cv::Point> rival; // the corner of another place that fits about as well
  cv::Point origin; // the haystack's corner in its source frame
  uint64_t seq = 0; // of the haystack
  int64_t stampNs = 0;
};
