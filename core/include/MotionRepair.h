// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include "MotionStream.h"
#pragma once

#include <cstdint>
#include <functional>
#include <optional>
#include <vector>

#include "ControllerLink.h"
#include "MotionJournal.h"

namespace Motion {

// What a lane's packets came to when a reply is lost, late or a refusal.
// See docs/spec/orchestration/motion-stream.md#repair
class LaneRepair {
public:
  enum class Verdict {
    // The controller holds the packet and `held`, the ones before it whose
    // replies were lost.
    Taken,
    // Acknowledged by a later one's reply: it holds the packet's own span.
    TakenBefore,
    // Its reply was lost, or it was refused for following one that was: a
    // STATE asked for now tells which the controller holds.
    Unknown,
    // Nothing: a lane starting again, or one behind a head to be retried.
    Moot,
    // A head refused as late: planned again with a longer lead.
    Retry,
    // The lane starts again from where the controller stops it.
    Restart,
  };
  struct Reply {
    Verdict verdict;
    std::vector<SegmentPacket> held;
    // The controller queued a continuation of a head it refused.
    bool orphan = false;
  };
  // `restarting`: the lane starts again already. `retryable`: a refused head
  // can be taken back and planned again. `sends`: packets sent on the lane.
  Reply reply(const SegmentPacket &packet, const Controller::Response &response, int64_t sentNs,
              int64_t receivedNs, bool restarting, bool retryable, uint64_t sends);

  // What a STATE says of the packets with a lost reply.
  struct Found {
    // On the controller's queue, in order.
    std::vector<SegmentPacket> held;
    // To send again as they are.
    std::vector<SegmentPacket> again;
    // A head the controller never took: the lane goes back before it.
    std::optional<uint64_t> takeBackFrom;
    bool restart = false;
  };
  // The controller's queue ends before `tailSeq` at `end`. `earliestUs`: the
  // start a packet sent now must lie past, asked for once at most and told
  // whether a head was held. `snapshot`: the lane can go back before a head.
  Found reconcile(uint32_t tailSeq, Point16 end,
                  const std::function<double(bool headHeld)> &earliestUs, bool snapshot);

  void forget() { lost_.clear(); }
  void restarted() { refusals_ = 0; }

  size_t lost() const { return lost_.size(); }
  // When the first of the lost was sent, and the last found lost.
  int64_t lostSentNs() const { return lostSentNs_; }
  int64_t lostSinceNs() const { return lostSinceNs_; }
  // The lane was refused more often in a row than a program is kept through.
  bool hopeless() const { return refusals_ > 3; }

private:
  // Packets whose reply was lost, or refused for following one, in order.
  std::vector<SegmentPacket> lost_;
  int64_t lostSentNs_ = 0, lostSinceNs_ = 0;
  uint64_t acked_ = 0;
  // The head last retried, and the last packet sent before its refusal came:
  // its continuations are refused with it.
  std::optional<uint64_t> retried_;
  uint64_t refusedThrough_ = 0;
  uint32_t refusals_ = 0;
};

} // namespace Motion
