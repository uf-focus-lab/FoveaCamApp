// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
#pragma once

// The IMM motion predictor as a plain object: one tracked picture in, the direction
// and velocity of its object out.
// spec: docs/spec/orchestration/vision.md#imm-predictor

#include <memory>
#include <string>

#include "MotionPorts.h"
#include "TrackResult.h"

class TrackPredictor {
public:
  virtual ~TrackPredictor() = default;
  /** The pinhole of the tracked picture, px. */
  virtual void lens(Motion::Vec2 focal, Motion::Vec2 center) = 0;
  /** Null when nothing is known of the object yet. */
  virtual Motion::TrackSample::Ptr track(const TrackResult &r) = 0;

  static std::unique_ptr<TrackPredictor> create(const std::string &name);
};
