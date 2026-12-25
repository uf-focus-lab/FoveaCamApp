// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include "MotionStream.h"
#pragma once

#include <cstdint>
#include <deque>
#include <map>
#include <optional>
#include <string>
#include <utility>

#include "MotionJournal.h"
#include "MotionStream.h"

namespace Motion {

// An exposure on its way to the controller, with what its record will say of
// the plan it was made on.
struct Trigger {
  uint64_t key = 0;
  uint64_t openUs = 0;
  uint32_t pulseUs = 0;
  uint8_t cameras = 0;
  ExposureRecord::Origin origin = ExposureRecord::Origin::Request;
  uint32_t visitId = 0;
  size_t visitIndex = 0;
  uint64_t visitGen = 0;
  uint32_t jumpUs = 0;
  Bound jumpBound = Bound::None;
  double strayRad = -1;
  uint64_t requestId = 0;
  uint32_t occurrence = 0;
  uint32_t slot = ExposureEvent::UNLABELLED, program = ExposureEvent::UNLABELLED;
  bool skipped = false;
  // Sooner after a camera's previous close than a camera with no readout set
  // is assumed to frame.
  bool unpaced = false;
  // A repeating trigger that may fire only while its lanes are on path.
  bool onPath = false;
  // It fires through a transfer: its residual is from the path asked for.
  bool through = false;
  // Its record arrived while it was still queued or in flight.
  bool recorded = false;
  uint32_t settleUs = 0;
  bool hasRef[2] = {false, false};
  Reference ref[2];
  // A raster visit's sweep tolerance per eye, d.
  double sweepToleranceD[2] = {0, 0}, reach[2] = {1, 1};
  uint64_t update[2] = {0, 0};
  std::string calibrationId;
  uint32_t commandLeadUs = 0;
  Profile profile = Profile::Baseline;
  Vec2 lag[2];
};

uint8_t eyesOf(uint8_t cameras);

// Joins a trigger with what the controller says of it, the path the journal
// holds under its window and what each lane aimed at then.
// See docs/spec/orchestration/motion-stream.md#records
class ExposureJoiner {
public:
  ExposureJoiner(const Journal &journal, const ClockModel &clock) : journal_(journal), clock_(clock) {}

  // The lane aims at `ref` from `fromUs` on; `update` is its track's sample.
  void aimed(int lane, uint64_t fromUs, const Reference &ref, uint64_t update);
  // The sample `update` was measured at `measured` and moved inward.
  void shifted(uint64_t update, const Track &measured);
  // The lane is off its plan: over a span, or from `fromUs` until it resumes.
  void offPlan(int lane, uint64_t fromUs, uint64_t untilUs = UINT64_MAX);
  void resumes(int lane, uint64_t atUs);
  void forget(uint64_t nowUs);

  // What the controller said: its record, a refusal or skip decided here, or
  // nothing.
  enum class Source { Controller, Host, Silent };
  // `lanes`: as configured now.
  ExposureRecord join(const Trigger &trigger, const Packet::Exposure &exposure, Source source,
                      const Lane *const (&lanes)[2]) const;

private:
  struct Aimed {
    uint64_t fromUs;
    Reference ref;
    uint64_t update;
  };
  bool leftPlan(int lane, const EyeExposure &eye, const Trigger &trigger) const;

  const Journal &journal_;
  const ClockModel &clock_;
  std::deque<Aimed> aims_[2];
  std::deque<std::pair<uint64_t, uint64_t>> offPlan_[2];
  std::map<uint64_t, Track> shifted_;
};

} // namespace Motion
