// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <cstdint>
#include <deque>
#include <mutex>
#include <optional>
#include <vector>

#include "MotionStream.h"

namespace Motion {

// One SEGMENTS packet and the reported mirror path its motion draws.
struct SegmentPacket {
  uint32_t firstSeq;
  uint64_t tStart;
  Point16 p0;
  std::vector<Segment> segments;
  // The first packet of a replacement: it cuts the controller's queue at its
  // start.
  bool head;
  uint64_t mirrorFrom;
  std::vector<MirrorSample> mirror;
  // The head this packet continues.
  uint64_t replacement = 0;
  // Send order on its lane.
  uint64_t sent = 0;
  // Nonzero: each segment repeats the one this many before it, and the packet
  // says only that.
  uint32_t back = 0;

  uint32_t lastSeq() const { return firstSeq + uint32_t(segments.size()) - 1; }
  uint64_t endUs() const;
};

// The command of `path` at `t`; its first pose before it starts.
Vec2 commandAt(const std::deque<SentSegment> &path, double t);

int16_t roundD(double d);

// What the controller plays: per lane, the segments it acknowledged and the
// mirror path reported under them, for JOURNAL_KEEP_US. One thread writes;
// any reads.
// See docs/spec/orchestration/motion-stream.md#journal
constexpr uint64_t JOURNAL_KEEP_US = 5'000'000;

class Journal {
public:
  // An acknowledged packet replaces everything from its start on.
  void record(int lane, const SegmentPacket &packet);

  std::vector<SentSegment> since(int lane, uint64_t fromUs) const;
  // The end of the lane's last segment; 0 without one.
  double endUs(int lane) const;
  // The segments that play in [fromUs, closeUs] and the mirror samples over
  // [openUs, closeUs] with one beyond each end.
  void window(int lane, uint64_t fromUs, uint64_t openUs, uint64_t closeUs, EyeExposure &out) const;
  // Both lanes' command and mirror at `t`, of one instant of the journal.
  void poses(double t, EyePose (&eyes)[2]) const;

  // How the controller brakes a lane: each axis over `halfUs` to rest, or at
  // constant deceleration.
  struct BrakeRule {
    std::optional<double> halfUs[2];
    double rangeD = 0;
    // It stopped where it was.
    bool hold = false;
  };
  struct Braked {
    // The whole path, its end the brake from its start to rest.
    std::deque<SentSegment> path;
    // The start of the first segment that differs from the journal's.
    uint64_t keptUs = 0;
    uint64_t restUs = 0;
  };
  // The lane's path ended by a brake the controller ran from `t0` to `rest`;
  // none for a brake before the journal.
  std::optional<Braked> braked(int lane, uint64_t t0, Point16 rest, const BrakeRule &rule) const;
  // Takes `path`, and `mirror` in place of the samples from `mirrorFromUs`.
  void brake(int lane, std::deque<SentSegment> path, uint64_t mirrorFromUs,
             const std::vector<MirrorSample> &mirror);

private:
  mutable std::mutex mtx_;
  std::deque<SentSegment> segments_[2];
  std::deque<MirrorSample> mirror_[2];
};

} // namespace Motion
