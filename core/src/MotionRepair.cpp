// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include "MotionStream.h"
#include "MotionRepair.h"

#include <algorithm>
#include <iterator>
#include <utility>

namespace Motion {

using Controller::Failure;
using Protocol::Status;

LaneRepair::Reply LaneRepair::reply(const SegmentPacket &packet, const Controller::Response &r,
                                    int64_t sentNs, int64_t receivedNs, bool restarting, bool retryable,
                                    uint64_t sends) {
  const bool ok = r.ok();
  const bool behindRetried = packet.replacement == retried_;
  if (ok && !packet.head && behindRetried && packet.sent <= refusedThrough_)
    return {Verdict::Restart, {}, true};
  if (ok) {
    acked_ = std::max(acked_, packet.sent);
    refusals_ = 0;
    return {Verdict::Taken, std::exchange(lost_, {})};
  }
  if (restarting || behindRetried)
    return {Verdict::Moot, {}};
  const bool lost = r.failure == Failure::Lost, rejected = r.failure == Failure::Rejected;
  if (lost && acked_ > packet.sent)
    return {Verdict::TakenBefore, {}};
  if (lost || (!lost_.empty() && rejected && r.status == Status::Gap)) {
    if (lost_.empty())
      lostSentNs_ = sentNs;
    lost_.push_back(packet);
    lostSinceNs_ = receivedNs;
    return {Verdict::Unknown, {}};
  }
  if (!rejected)
    return {Verdict::Restart, {}};
  if (packet.head && r.status == Status::Late && retryable) {
    retried_ = packet.replacement;
    refusedThrough_ = sends;
    return {Verdict::Retry, {}};
  }
  refusals_++;
  return {Verdict::Restart, {}};
}

LaneRepair::Found LaneRepair::reconcile(uint32_t tailSeq, Point16 end,
                                        const std::function<double(bool)> &earliestUs,
                                        bool snapshot) {
  Found out;
  std::vector<SegmentPacket> lost = std::exchange(lost_, {});
  size_t held = 0;
  for (size_t i = lost.size(); i-- > 0;) {
    const Point16 last = lost[i].segments.back().p3();
    if (lost[i].lastSeq() + 1 == tailSeq && last.x == end.x && last.y == end.y) {
      held = i + 1;
      break;
    }
  }
  const auto split = lost.begin() + long(held);
  out.held.assign(std::make_move_iterator(lost.begin()), std::make_move_iterator(split));
  if (split == lost.end())
    return out;
  const bool heldHead = held && out.held.front().head;
  if (split->firstSeq == tailSeq && double(split->tStart) > earliestUs(heldHead))
    out.again.assign(std::make_move_iterator(split), std::make_move_iterator(lost.end()));
  else if (!held && split->head && snapshot)
    out.takeBackFrom = split->tStart;
  else
    out.restart = true;
  return out;
}

} // namespace Motion
