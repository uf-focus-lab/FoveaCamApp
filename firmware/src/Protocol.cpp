// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, zhangyuxuan@ufl.edu
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include <Arduino.h>
#include <algorithm>

#include <Protocol/Packet.h>
#include <Protocol/Version.h>

#include "Capture.h"
#include "Firmware.h"
#include "Global.h"
#include "Motion.h"
#include "Safety.h"

void Protocol::push(Protocol::RawPacket &packet) {
  if (COBS::tx.encode(packet.finalize()))
    Serial.write(COBS::tx.data(), COBS::tx.size());
}

void Protocol::send(Protocol::RawPacket &packet) {
  if (packet.header().sequence == 0) return;
  if (Protocol::method(packet.header().header) == ACK) Safety::renew();
  push(packet);
}

void Protocol::reject(const Sequence &seq, Property p, Status code,
                      const char *reason) {
  if (seq == 0) return;
  RawPacket packet{REJ, p, seq};
  const auto size =
      std::min(std::strlen(reason), COBS::MaxPacketSize - sizeof(Header) - 1);
  packet.resize(sizeof(Header) + 1 + size);
  packet.data()[0] = static_cast<uint8_t>(code);
  std::memcpy(packet.data() + 1, reason, size);
  send(packet);
}

namespace {

using Protocol::Status;

template <class P, class Payload>
void acknowledge(Protocol::Sequence seq, const Payload &payload) {
  auto packet = P::Create::ACK(seq);
  packet.setPayload(payload);
  Protocol::send(packet);
}

void refuse(Protocol::Sequence seq, Protocol::Property p, Outcome failure) {
  Protocol::reject(seq, p, failure->code, failure->text);
}

} // namespace

#define HANDLE_GET(T)                                                          \
  template <> void Packet::T::Prototype::GET(const Protocol::Sequence &seq)

#define HANDLE_SET(T)                                                          \
  template <>                                                                  \
  void Packet::T::Prototype::SET(const Protocol::Sequence &seq,                \
                                 Inflated payload)

HANDLE_GET(Version) {
  acknowledge<Prototype>(seq, Payload{{},
                                      Protocol::Version::Major,
                                      Protocol::Version::Minor,
                                      Protocol::Version::Patch});
}

HANDLE_GET(State) { acknowledge<Prototype>(seq, Firmware::state(true)); }

HANDLE_SET(Enable) { Safety::enable(seq, payload); }

HANDLE_SET(Bias) {
  namespace L = Protocol::Limits;
  if (Safety::enabled() || !Safety::settled())
    return reject(seq, Status::Busy, "Disable to change the bias");
  if (payload.bias < L::BIAS_MIN || payload.bias > L::BIAS_MAX)
    return reject(seq, Status::Range, "Bias outside BIAS_MIN..BIAS_MAX");
  Global::bias = payload.bias;
  acknowledge<Prototype>(seq, payload);
}

HANDLE_SET(LogLevel) {
  if (payload.level > Payload::VERB)
    return reject(seq, Status::Range, "Invalid log level");
  Global::log_level = payload.level;
  acknowledge<Prototype>(seq, payload);
}

HANDLE_SET(Segments) {
  if (!Safety::enabled() || !Safety::settled())
    return reject(seq, Status::Disabled, "Mirror drivers are disabled");
  const uint64_t now = Global::now();
  if (auto failure = Motion::append(payload.head, payload.items, now))
    return refuse(seq, PROPERTY, failure);
  const auto lane = Motion::status(payload.head.lane);
  acknowledge<Prototype>(
      seq, ::Packet::SegmentsAck{payload.head.lane, now, lane.playing_seq,
                                 lane.tail_seq, lane.free, lane.x, lane.y});
}

HANDLE_SET(Triggers) {
  if (!Safety::settled())
    return reject(seq, Status::Disabled, "Disarm in progress");
  const uint64_t now = Global::now();
  if (auto failure = Capture::enqueue(payload.head, payload.items, now))
    return refuse(seq, PROPERTY, failure);
  acknowledge<Prototype>(
      seq, ::Packet::TriggersAck{now, Capture::tail(), Capture::free()});
}

template <> void Packet::Halt::Prototype::SET(const Protocol::Sequence &seq) {
  if (Safety::armed()) Motion::halt();
  Capture::cancelQueued(Status::Cancelled);
  ::Packet::HaltAck ack{};
  ack.now = Global::now();
  for (uint8_t lane = 0; lane < ::Packet::LANES; lane++) {
    const auto status = Motion::status(lane);
    ack.tail_seq[lane] = status.tail_seq;
    ack.x[lane] = status.x;
    ack.y[lane] = status.y;
  }
  ack.tail_id = Capture::tail();
  acknowledge<Prototype>(seq, ack);
}
