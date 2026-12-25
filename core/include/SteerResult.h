// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
#pragma once

// Where both eyes should look, from one decision.

#include "MotionPorts.h"

constexpr const char *STEER_TAG = "steer";

struct SteerResult : Shared<SteerResult> {
  Motion::TrackSample::Ptr eye[2]; // [L, R]
};
