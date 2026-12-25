// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include "MotionFeeder.h"

#include <algorithm>
#include <cmath>
#include <iterator>

namespace Motion {

namespace {
constexpr double STALL_MAX_US = 150'000, STALL_MARGIN = 1.5;
constexpr double HALF_LIFE_NS = 10e9;
} // namespace

// ---- Reserve ------------------------------------------------------------------

void Reserve::served(int64_t hostNs) {
  if (servedNs_) {
    const double gap = double(hostNs - servedNs_) / 1e3;
    stallUs_ = std::max(gap, stallUs_ * std::exp2(-double(hostNs - servedNs_) / HALF_LIFE_NS));
  }
  servedNs_ = hostNs;
}

void Reserve::replied(int64_t sentNs, int64_t receivedNs) {
  replyUs_ = std::max(double(receivedNs - sentNs) / 1e3, replyUs(receivedNs));
  repliedNs_ = receivedNs;
}

double Reserve::replyUs(int64_t hostNs) const {
  return replyUs_ * std::exp2(-double(hostNs - repliedNs_) / HALF_LIFE_NS);
}

double Reserve::us(int64_t hostNs) const {
  return std::min(std::max(stallUs_ + replyUs(hostNs), double(leastUs_)) * STALL_MARGIN, STALL_MAX_US);
}

bool Reserve::outlasted() const { return stallUs_ * STALL_MARGIN >= STALL_MAX_US; }

// ---- LaneQueue ----------------------------------------------------------------

void LaneQueue::add(const Replacement &r, bool head, uint64_t lead,
                    const std::vector<MirrorSample> &mirror) {
  namespace L = Protocol::Limits;
  auto sample = mirror.begin();
  uint32_t seq = r.first_seq;
  uint64_t t = r.t_start_us;
  Point16 p0 = r.p0;
  for (size_t i = 0, last; i < r.segments.size(); i = last) {
    const bool repeats = i >= r.fresh && seq + L::LANE_SEGMENTS >= written_ + r.back;
    last = std::min(r.segments.size(), i + (repeats ? L::REPEATS_PER_PACKET : L::SEGMENTS_PER_PACKET));
    if (i < r.fresh)
      last = std::min(last, r.fresh);
    const bool first = head && i == 0;
    if (first)
      replacements_++;
    SegmentPacket out{seq, t, p0, {r.segments.begin() + long(i), r.segments.begin() + long(last)},
                      first, t + lead, {}, replacements_, 0, repeats ? r.back : 0};
    if (i == 0 && sample != mirror.end())
      out.mirrorFrom = std::min(out.mirrorFrom, sample->tUs);
    t = out.endUs();
    p0 = out.segments.back().p3();
    const bool final = last == r.segments.size();
    while (sample != mirror.end() && (final || sample->tUs < t + lead))
      out.mirror.push_back(*sample++);
    seq += uint32_t(out.segments.size());
    written_ = std::max(written_, seq);
    waiting_.push_back(std::move(out));
  }
}

void LaneQueue::again(std::vector<SegmentPacket> packets) {
  waiting_.insert(waiting_.begin(), std::make_move_iterator(packets.begin()),
                  std::make_move_iterator(packets.end()));
}

bool LaneQueue::ready() const {
  if (waiting_.empty())
    return false;
  const SegmentPacket &out = waiting_.front();
  if (out.head && inFlight_)
    return false;
  // A refused head takes down what followed it: nothing else may.
  if (headInFlight_ && out.replacement != headReplacement_)
    return false;
  return out.segments.size() <= room_;
}

SegmentPacket LaneQueue::take() {
  SegmentPacket out = std::move(waiting_.front());
  waiting_.pop_front();
  inFlight_++;
  room_ -= std::min<uint32_t>(room_, uint32_t(out.segments.size()));
  out.sent = ++sends_;
  sentEndUs_ = out.endUs();
  if (out.head) {
    headInFlight_ = true;
    headReplacement_ = out.replacement;
  }
  return out;
}

void LaneQueue::answered(const SegmentPacket &packet) {
  inFlight_--;
  if (packet.head)
    headInFlight_ = false;
}

void LaneQueue::reported(uint32_t playingSeq, uint32_t tailSeq, uint32_t room) {
  playing_ = playingSeq;
  tail_ = tailSeq;
  if (!inFlight_)
    room_ = room;
}

void LaneQueue::halted(uint32_t tailSeq) {
  clear();
  sentEndUs_ = 0;
  tail_ = tailSeq;
}

bool LaneQueue::headWaiting() const {
  return std::any_of(waiting_.begin(), waiting_.end(), [](const SegmentPacket &p) { return p.head; });
}

} // namespace Motion
