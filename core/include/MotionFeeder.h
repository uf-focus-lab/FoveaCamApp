// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <algorithm>
#include <cstdint>
#include <deque>
#include <vector>

#include <Motion/Lane.h>
#include <Protocol/Limits.h>

#include "MotionJournal.h"

namespace Motion {

// How long a moving queue plays on past the lead with nothing sent: 1.5 times
// the longest recent gap between services and wait for a reply together, or
// the configured least, up to 150 ms. What it remembers halves every 10 s.
// See docs/spec/orchestration/motion-stream.md#feeder
class Reserve {
public:
  explicit Reserve(uint32_t leastUs) : leastUs_(leastUs) {}

  // The planner served the lanes.
  void served(int64_t hostNs);
  // The queues were drawn past the work until now: it was no stall.
  void excuse(int64_t hostNs) { servedNs_ = hostNs; }
  void replied(int64_t sentNs, int64_t receivedNs);

  double stallUs() const { return stallUs_; }
  double replyUs(int64_t hostNs) const;
  double us(int64_t hostNs) const;
  // The gaps alone outlast the deepest reserve.
  bool outlasted() const;

private:
  const uint32_t leastUs_;
  double stallUs_ = 0, replyUs_ = 0;
  int64_t servedNs_ = 0, repliedNs_ = 0;
};

// How far ahead of now a lane's plan is kept: `wantedUs`, and never topped up
// later than `leastUs`, what a splice's lead and a stall's reserve play.
struct Depth {
  uint64_t wantedUs, leastUs;

  // A plan ending within this of now is topped up, to `fillUs`: a quarter of
  // the depth past it, so top-ups come no closer together than that.
  uint64_t lowWaterUs() const { return std::max(wantedUs - wantedUs / 4, leastUs); }
  uint64_t fillUs() const { return std::max(wantedUs, lowWaterUs() + wantedUs / 4); }

  enum class Feed { Enough, TopUp };
  Feed feed(double nowUs, uint64_t endUs) const {
    return double(endUs) < nowUs + double(lowWaterUs()) ? Feed::TopUp : Feed::Enough;
  }
};

// A lane's packets on their way: sent in order, as many as the controller has
// room for, a replacement's head alone and the rest behind it without waiting
// for its reply.
// See docs/spec/orchestration/motion-stream.md#feeder
class LaneQueue {
public:
  // Cuts `motion` into packets, each with the part of `mirror` it draws,
  // `mirrorLeadUs` behind its command; `head` when it replaces. What repeats
  // segments the controller still holds goes as a repeat of them.
  void add(const Replacement &motion, bool head, uint64_t mirrorLeadUs,
           const std::vector<MirrorSample> &mirror);
  // Packets sent before that go again, ahead of all others.
  void again(std::vector<SegmentPacket> packets);
  void clear() { waiting_.clear(); }

  // Whether the first packet may go now.
  bool ready() const;
  // Takes it, on its way.
  SegmentPacket take();
  // Its reply came, or never will.
  void answered(const SegmentPacket &packet);
  // The controller's queue as it reports it; its room only with nothing in
  // flight.
  void reported(uint32_t playingSeq, uint32_t tailSeq, uint32_t room);
  // The controller's queue ends at `tailSeq` at rest: nothing sent plays on.
  void halted(uint32_t tailSeq);
  void restarted() { sentEndUs_ = 0; }

  bool headWaiting() const;
  bool headInFlight() const { return headInFlight_; }
  uint32_t inFlight() const { return inFlight_; }
  uint32_t playing() const { return playing_; }
  uint32_t tail() const { return tail_; }
  uint32_t room() const { return room_; }
  uint64_t sends() const { return sends_; }
  // The end of the latest segment sent.
  uint64_t sentEndUs() const { return sentEndUs_; }

private:
  std::deque<SegmentPacket> waiting_;
  uint32_t inFlight_ = 0;
  bool headInFlight_ = false;
  uint64_t headReplacement_ = 0, replacements_ = 0;
  uint32_t playing_ = 0, tail_ = 0, room_ = Protocol::Limits::LANE_SEGMENTS;
  uint64_t sends_ = 0, sentEndUs_ = 0;
  // One past the last segment queued since the lane started: the controller's
  // ring keeps the last LANE_SEGMENTS written.
  uint32_t written_ = 0;
};

} // namespace Motion
