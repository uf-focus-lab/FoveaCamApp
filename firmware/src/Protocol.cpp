// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, zhangyuxuan@ufl.edu
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include <Arduino.h>
#include <algorithm>

#include <Protocol/Packet.h>
#include <Protocol/Version.h>

#include "Binding.h"
#include "Boot.h"
#include "Capture.h"
#include "Firmware.h"
#include "Global.h"
#include "Motion.h"
#include "Platform.h"
#include "Safety.h"
#include "Store.h"
#include "Throttle.h"

namespace {

volatile uint32_t dropped = 0;

// COBS adds one byte per 254 and the delimiter.
constexpr size_t encoded(size_t packet) { return packet + packet / 254 + 2; }

} // namespace

uint32_t Firmware::txDropped() { return dropped; }

bool Protocol::room(size_t payload) {
  return size_t(Serial.availableForWrite()) >=
         encoded(sizeof(Header) + payload);
}

bool Protocol::push(Protocol::RawPacket &packet) {
  packet.finalize();
  if (!room(packet.dataSize()) ||
      !COBS::tx.encode(packet.bytes(), packet.size())) {
    dropped = dropped + 1;
    Safety::fault(::Packet::FaultKind::TxDropped, ::Packet::NO_LANE, 0,
                  int32_t(dropped));
    return false;
  }
  Platform::writeSerial(COBS::tx.data(), COBS::tx.size());
  return true;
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
      std::min(std::strlen(reason), RawPacket::CAPACITY - sizeof(Header) - 1);
  packet.resize(sizeof(Header) + 1 + size);
  packet.data()[0] = static_cast<uint8_t>(code);
  std::memcpy(packet.data() + 1, reason, size);
  send(packet);
}

namespace {

namespace L = Protocol::Limits;
using Protocol::Status;

Throttle biasThrottle, storeThrottle;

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
  if (payload.bias < L::BIAS_MIN || payload.bias > L::BIAS_MAX)
    return reject(seq, Status::Range, "Bias outside BIAS_MIN..BIAS_MAX");
  if (Safety::enabled() || !Safety::settled())
    return reject(seq, Status::Busy, "Disable to change the bias");
  if (!biasThrottle.allow(Global::now(), L::BIAS_INTERVAL_US))
    return reject(seq, Status::Throttled, "BIAS repeated too soon");
  Global::bias = payload.bias;
  acknowledge<Prototype>(seq, payload);
}

HANDLE_SET(LogLevel) {
  if (payload.level > Payload::VERB)
    return reject(seq, Status::Range, "Invalid log level");
  Global::log_level = payload.level;
  acknowledge<Prototype>(seq, payload);
}

// Queues motion on `lane` by `append(now)` and answers with the queue.
template <class P, class Append>
void queueMotion(Protocol::Sequence seq, uint8_t lane, Append append) {
  if (lane >= ::Packet::LANES)
    return P::reject(seq, Status::Malformed, "Unknown lane");
  if (!Safety::enabled() || !Safety::settled())
    return P::reject(seq, Status::Disabled, "Mirror drivers are disabled");
  const uint64_t now = Global::now();
  if (auto failure = append(now)) return refuse(seq, P::PROPERTY, failure);
  const auto s = Motion::status(lane);
  acknowledge<P>(seq, ::Packet::SegmentsAck{lane, now, s.playing_seq, s.tail_seq,
                                            s.free, s.x, s.y});
}

HANDLE_SET(Segments) {
  queueMotion<Prototype>(seq, payload.head.lane, [&](uint64_t now) {
    return Motion::append(payload.head, payload.items, now);
  });
}

HANDLE_SET(Repeat) {
  queueMotion<Prototype>(seq, payload.lane, [&](uint64_t now) {
    return Motion::repeat(payload, now);
  });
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

// ---- STORE ------------------------------------------------------------------

namespace {

using ::Packet::StoreOp;

uint8_t staged[L::STORE_RECORD_BYTES];

template <typename T> bool exact(const ::Packet::Store::View &v, T &out) {
  return v.size == sizeof(T) && v.as(out);
}

// Writes need the drivers off and no trigger in flight: a flash write masks
// interrupts for up to a sector erase.
Outcome writable(bool throttled = true) {
  if (!Safety::idle())
    return REFUSE(Busy, "Disable and finish the triggers to write the store");
  if (throttled &&
      !storeThrottle.allow(Global::now(), L::STORE_COMMIT_INTERVAL_US))
    return REFUSE(Throttled, "Store write repeated too soon");
  return nullptr;
}

void storeAck(Protocol::Sequence seq, StoreOp op) {
  acknowledge<::Packet::Store>(
      seq, ::Packet::StoreAck{uint8_t(op), Store::revision(), Store::digest()});
}

void list(Protocol::Sequence seq, const ::Packet::Store::View &v) {
  ::Packet::StoreList request;
  if (!exact(v, request))
    return ::Packet::Store::reject(seq, Status::Malformed, "Bad LIST");
  const uint8_t total = Store::count();
  if (request.first > total)
    return ::Packet::Store::reject(seq, Status::Range, "first past the end");
  const uint8_t n = std::min<uint8_t>(L::STORE_LIST_ENTRIES,
                                      uint8_t(total - request.first));
  ::Packet::StoreListReply head{uint8_t(StoreOp::List), Store::revision(),
                                Store::digest(), total, request.first, n};
  auto packet = ::Packet::Store::Create::ACK(seq);
  packet.resize(sizeof(Protocol::Header) + sizeof head +
                n * sizeof(::Packet::StoreEntry));
  std::memcpy(packet.data(), &head, sizeof head);
  for (uint8_t i = 0; i < n; i++)
    std::memcpy(packet.data() + sizeof head + i * sizeof(::Packet::StoreEntry),
                &Store::entry(uint8_t(request.first + i)),
                sizeof(::Packet::StoreEntry));
  Protocol::send(packet);
}

void read(Protocol::Sequence seq, const ::Packet::Store::View &v) {
  ::Packet::StoreRead request;
  if (!exact(v, request))
    return ::Packet::Store::reject(seq, Status::Malformed, "Bad READ");
  if (request.revision != Store::revision())
    return ::Packet::Store::reject(seq, Status::Stale, "Store revision changed");
  if (request.index >= Store::count())
    return ::Packet::Store::reject(seq, Status::Range, "No such entry");
  const uint16_t total = Store::size(request.index);
  if (request.offset > total)
    return ::Packet::Store::reject(seq, Status::Range, "Offset past the record");
  const uint8_t n = uint8_t(std::min<uint16_t>(L::STORE_CHUNK_BYTES,
                                               uint16_t(total - request.offset)));
  ::Packet::StoreReadReply head{uint8_t(StoreOp::Read), request.revision,
                                request.index, request.offset, total, n};
  auto packet = ::Packet::Store::Create::ACK(seq);
  packet.resize(sizeof(Protocol::Header) + sizeof head + n);
  std::memcpy(packet.data(), &head, sizeof head);
  if (auto failure = Store::read(request.index, request.offset,
                                 packet.data() + sizeof head, n))
    return refuse(seq, Protocol::Property::STORE, failure);
  Protocol::send(packet);
}

void write(Protocol::Sequence seq, const ::Packet::Store::View &v) {
  ::Packet::StoreWrite request;
  if (!v.as(request) || request.count > L::STORE_CHUNK_BYTES ||
      v.size != sizeof request + request.count)
    return ::Packet::Store::reject(seq, Status::Malformed, "Bad WRITE");
  if (request.offset + request.count > sizeof staged)
    return ::Packet::Store::reject(seq, Status::Range, "WRITE past the record");
  std::memcpy(staged + request.offset, v.data + sizeof request, request.count);
  acknowledge<::Packet::Store>(seq, request);
}

void commit(Protocol::Sequence seq, const ::Packet::Store::View &v) {
  ::Packet::StoreCommit request;
  if (!exact(v, request))
    return ::Packet::Store::reject(seq, Status::Malformed, "Bad COMMIT");
  if (request.length < sizeof(Calibration::Header) ||
      request.length > sizeof staged)
    return ::Packet::Store::reject(seq, Status::Range, "Bad record length");
  if (auto failure = writable()) return refuse(seq, Protocol::Property::STORE, failure);
  if (auto failure = Binding::commit(staged, request.length))
    return refuse(seq, Protocol::Property::STORE, failure);
  storeAck(seq, StoreOp::Commit);
}

void remove(Protocol::Sequence seq, const ::Packet::Store::View &v) {
  ::Packet::StoreDelete request;
  if (!exact(v, request))
    return ::Packet::Store::reject(seq, Status::Malformed, "Bad DELETE");
  if (auto failure = writable()) return refuse(seq, Protocol::Property::STORE, failure);
  if (auto failure = Store::remove(request.id))
    return refuse(seq, Protocol::Property::STORE, failure);
  storeAck(seq, StoreOp::Delete);
}

void format(Protocol::Sequence seq, const ::Packet::Store::View &v) {
  ::Packet::StoreFormat request;
  if (!exact(v, request) || request.magic != ::Packet::STORE_FORMAT_MAGIC)
    return ::Packet::Store::reject(seq, Status::Malformed, "Bad FORMAT");
  if (auto failure = writable()) return refuse(seq, Protocol::Property::STORE, failure);
  if (auto failure = Store::format())
    return refuse(seq, Protocol::Property::STORE, failure);
  storeAck(seq, StoreOp::Format);
}

void reload(Protocol::Sequence seq, const ::Packet::Store::View &v) {
  ::Packet::StoreReload request;
  if (!exact(v, request))
    return ::Packet::Store::reject(seq, Status::Malformed, "Bad RELOAD");
  Boot::clearWatchdogResets();
  Store::load(false);
  storeAck(seq, StoreOp::Reload);
}

} // namespace

void Packet::Store::GET(const Protocol::Sequence &seq, Inflated v) {
  switch (v.op()) {
  case StoreOp::List: return list(seq, v);
  case StoreOp::Read: return read(seq, v);
  default: return reject(seq, Status::Unknown, "Unknown STORE GET operation");
  }
}

void Packet::Store::SET(const Protocol::Sequence &seq, Inflated v) {
  const bool safe = Boot::safeMode();
  switch (v.op()) {
  case StoreOp::Format: return format(seq, v);
  case StoreOp::Reload: return reload(seq, v);
  case StoreOp::Write:
  case StoreOp::Commit:
  case StoreOp::Delete:
    if (safe) return reject(seq, Status::SafeMode, "Safe mode");
    return v.op() == StoreOp::Write    ? write(seq, v)
           : v.op() == StoreOp::Commit ? commit(seq, v)
                                       : remove(seq, v);
  default: return reject(seq, Status::Unknown, "Unknown STORE SET operation");
  }
}

// ---- BIND -------------------------------------------------------------------

HANDLE_SET(Bind) {
  if (payload.reassign > 1 || payload.role >= Calibration::ROLES)
    return reject(seq, Status::Malformed, "Invalid BIND request");
  if (payload.reassign) {
    if (auto failure = writable(false)) return refuse(seq, PROPERTY, failure);
    if (payload.serials[payload.role] == 0)
      return reject(seq, Status::Range, "Reassignment needs a serial");
  }
  if (!Binding::throttle(Global::now()))
    return reject(seq, Status::Throttled, "BIND repeated too soon");
  ::Packet::BindReply reply{};
  if (auto failure = Binding::bind(payload, reply))
    return refuse(seq, PROPERTY, failure);
  acknowledge<Prototype>(seq, reply);
}

// ---- DIAG -------------------------------------------------------------------

HANDLE_GET(Diag) { acknowledge<Prototype>(seq, Boot::report()); }

HANDLE_SET(Diag) {
  const bool known = payload.action == uint8_t(::Packet::DiagAction::Hang) ||
                     payload.action == uint8_t(::Packet::DiagAction::Crash);
  if (payload.magic != ::Packet::DIAG_MAGIC || !known ||
      payload.check != uint8_t(~payload.action))
    return reject(seq, Status::Malformed, "Invalid diagnostic request");
  if (!Safety::idle())
    return reject(seq, Status::Busy, "Disable to run a diagnostic");
  acknowledge<Prototype>(seq, payload);
  Serial.flush();
  if (payload.action == uint8_t(::Packet::DiagAction::Hang)) Boot::hang();
  crash("Diagnostic crash");
}
