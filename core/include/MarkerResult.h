// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
#pragma once

// The markers found in one camera frame.

#include <vector>

#include <Aravis/Frame.h>
#include <opencv2/core.hpp>
#include <pointer.h>

constexpr const char *MARKER_TAG = "marker";

struct MarkerDetection {
  int id;
  std::vector<cv::Point2f> corners;
};

struct MarkerDetectionResult : Shared<MarkerDetectionResult> {
  const Arv::Frame::Ptr frame;
  const cv::Size size;
  const int64_t stampNs;
  std::vector<MarkerDetection> detections;
  explicit MarkerDetectionResult(const Arv::Frame::Ptr &frame)
      : frame(frame), size(frame->width(), frame->height()), stampNs(int64_t(frame->device_timestamp)) {}
  /** Without a frame, for tests. */
  MarkerDetectionResult(cv::Size size, int64_t stampNs) : size(size), stampNs(stampNs) {}
};
