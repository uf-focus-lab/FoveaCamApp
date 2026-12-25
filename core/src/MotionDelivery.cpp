// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include "MotionDelivery.h"

#include <cstring>

#include "MotionPlanner.h"

namespace Motion {

void Stream::Delivery::segments(int lane, SegmentPacket out) const {
  const int64_t sent = host.nowNs();
  const auto packet = std::make_shared<SegmentPacket>(std::move(out));
  auto done = [inbox = inbox, lane, packet, sent, &host = host](Controller::Result<Packet::SegmentsAck> &&r) {
    const int64_t received = host.nowNs();
    inbox->post([r = std::move(r), lane, packet, sent, received](Planner &p) {
      p.onSegments(lane, *packet, r, sent, received);
    });
  };
  if (packet->back)
    return link->repeat({{}, uint8_t(lane), packet->firstSeq, packet->tStart, uint16_t(packet->back),
                         uint16_t(packet->segments.size())},
                        std::move(done));
  static_assert(sizeof(Packet::Segment) == sizeof(Segment));
  link->segments({uint8_t(lane), uint8_t(packet->segments.size()), packet->firstSeq, packet->tStart},
                 reinterpret_cast<const Packet::Segment *>(packet->segments.data()), std::move(done));
}

void Stream::Delivery::triggers(uint32_t firstId, const std::vector<Trigger> &chunk, bool resent) const {
  Packet::TriggersHeader head{};
  head.count = uint8_t(chunk.size());
  head.first_id = firstId;
  const int64_t sent = host.nowNs();
  auto payload = std::make_shared<std::vector<Packet::Trigger>>();
  for (const Trigger &t : chunk)
    payload->push_back({t.openUs, t.pulseUs, t.cameras});
  auto entries = std::make_shared<std::vector<Trigger>>(chunk);
  link->triggers(head, payload->data(),
                 [inbox = inbox, payload, entries, firstId, sent, resent,
                  &host = host](Controller::Result<Packet::TriggersAck> &&r) {
                   const int64_t received = host.nowNs();
                   inbox->post([r = std::move(r), entries, firstId, sent, resent, received](Planner &p) {
                     p.onTriggers(firstId, *entries, resent, r, sent, received);
                   });
                 });
}

void Stream::Delivery::halt() const {
  const int64_t sent = host.nowNs();
  link->halt([inbox = inbox, sent, &host = host](Controller::Result<Packet::HaltAck> &&r) {
    const int64_t received = host.nowNs();
    inbox->post([r = std::move(r), sent, received](Planner &p) { p.onHalt(r, sent, received); });
  });
}

void Stream::Delivery::state(int64_t asked) const {
  link->request(Protocol::GET, Protocol::STATE, nullptr, 0,
                [inbox = inbox, asked, &host = host](Controller::Response &&r) {
                  const int64_t received = host.nowNs();
                  std::optional<Packet::State> st;
                  if (r.ok() && r.payload.size() == sizeof(Packet::State))
                    std::memcpy(&st.emplace(), r.payload.data(), sizeof(Packet::State));
                  inbox->post([st, asked, received](Planner &p) { p.onStateReply(st, asked, received); });
                },
                Controller::Patience::Motion);
}

} // namespace Motion
