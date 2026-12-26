// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
#pragma once

// Where one picture was found in another.

#include <vector>

#include <opencv2/core.hpp>
#include <pointer.h>

constexpr const char *MATCH_TAG = "match";
/** Below this score a second place is as likely noise, and none is named. */
constexpr double RIVAL_SCORE = 0.35;

struct MatchResult : Shared<MatchResult> {
  cv::Rect rect;    // in the haystack's own pixels
  double score = 0; // -1 to 1; 0 for a needle without texture
  std::vector<cv::Point> rivals; // the corners of other places that fit about as well
  cv::Point origin; // the haystack's corner in its source frame
  uint64_t seq = 0; // of the haystack
  int64_t stampNs = 0;
};
