// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
#pragma once

// Where one picture was found in another.

#include <vector>

#include <pointer.h>

#include "EdgeMatcher.h"

constexpr const char *MATCH_TAG = "match";

struct MatchResult : Shared<MatchResult> {
  cv::Rect2d rect;    // in the haystack's own pixels
  double score = 0; // -1 to 1; 0 for a needle without texture
  bool sharp = false, tall = false; // as EdgeMatcher::Place
  std::vector<EdgeMatcher::Rival> rivals; // other places that fit about as well
  cv::Point origin; // the haystack's corner in its source frame
  uint64_t seq = 0; // of the haystack
  int64_t stampNs = 0, needleNs = 0; // of the haystack, of the needle
};
