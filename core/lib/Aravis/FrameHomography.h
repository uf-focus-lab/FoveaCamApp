// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <optional>

#include "MotionPose.h"
#include "ParamRing.h"
#include "SteeringMap.h"

namespace Arv {

enum class HSource : uint8_t { None, Pose, Ring };

// The homography a frame is warped by.
struct Applied {
  int64_t stampNs = 0, hostNs = 0;
  bool exposed = false;
  HSource source = HSource::None;
  std::optional<Motion::PoseSample> pose;
  Motion::Homography h{};
};

// Linked: H of the mirror pose at the middle of the frame's exposure, none
// without a pose or a steering map. Unlinked: the pushed sample nearest it.
inline Applied homographyFor(const Motion::FrameTime &frame, const Motion::PoseView *view, const ParamRing &ring) {
  Applied a{frame.stampNs, frame.midpointNs};
  if (!view) {
    if (ring.lookup(frame.midpointNs, a.h))
      a.source = HSource::Ring;
    return a;
  }
  a.pose = view->at(frame);
  if (!a.pose)
    return a;
  a.hostNs = a.pose->hostNs;
  a.exposed = a.pose->exposed;
  if (!a.pose->steering)
    return a;
  const Motion::Homography h = a.pose->steering->homography(a.pose->volts);
  if (std::all_of(h.begin(), h.end(), [](double v) { return std::isfinite(v); })) {
    a.source = HSource::Pose;
    a.h = h;
  }
  return a;
}

} // namespace Arv
