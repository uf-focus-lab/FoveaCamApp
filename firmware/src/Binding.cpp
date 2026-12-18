// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include "Binding.h"

#include <cstring>

#include "Store.h"
#include "Throttle.h"

namespace Binding {

namespace {

namespace L = Protocol::Limits;
using Calibration::Subject;
using Packet::BindResult;

Throttle limiter;
bool seen = false;
bool allMatched = false;
// CRC of the Binding record the last BIND compared against.
uint32_t against = 0;

struct Record {
  Calibration::Header header;
  Calibration::Binding binding;
};

bool load(Record &r) {
  return Store::find(Subject::Rig, r.header, r.binding);
}

void compare(const uint32_t (&serials)[Calibration::ROLES], const Record *r,
             Packet::BindReply &reply) {
  allMatched = r != nullptr;
  for (uint8_t role = 0; role < Calibration::ROLES; role++) {
    const uint32_t bound = r ? r->binding.serials[role] : 0;
    const BindResult result = bound == 0               ? BindResult::Absent
                              : bound == serials[role] ? BindResult::Match
                                                       : BindResult::Mismatch;
    reply.results[role] = uint8_t(result);
    allMatched = allMatched && result == BindResult::Match;
  }
  reply.reassigned = r ? r->binding.reassigned : 0;
  reply.revision = r ? r->binding.revision : 0;
  against = r ? r->header.crc32 : 0;
  seen = true;
}

Outcome reassign(Record &r, uint8_t role, uint32_t serial) {
  r.binding.serials[role] = serial;
  r.binding.revision++;
  r.binding.reassigned |= uint8_t(1u << role);
  Calibration::seal(r.header, r.binding);
  uint8_t bytes[sizeof r.header + sizeof r.binding];
  std::memcpy(bytes, &r.header, sizeof r.header);
  std::memcpy(bytes + sizeof r.header, &r.binding, sizeof r.binding);
  return Store::commit(bytes, sizeof bytes);
}

} // namespace

bool throttle(uint64_t now) { return limiter.allow(now, L::BIND_INTERVAL_US); }

Outcome commit(uint8_t *record, uint16_t size) {
  Record r;
  if (size != sizeof r.header + sizeof r.binding)
    return Store::commit(record, size);
  std::memcpy(&r.header, record, sizeof r.header);
  std::memcpy(&r.binding, record + sizeof r.header, sizeof r.binding);
  if (!Calibration::is<Calibration::Binding>(r.header) ||
      !Calibration::valid(r.header, &r.binding, sizeof r.binding))
    return Store::commit(record, size);
  Record previous;
  const bool replaces = Store::find(Subject(r.header.subject), previous.header,
                                    previous.binding);
  r.binding.revision = replaces ? previous.binding.revision + 1 : 1;
  r.binding.reassigned = 0;
  Calibration::seal(r.header, r.binding);
  std::memcpy(record, &r.header, sizeof r.header);
  std::memcpy(record + sizeof r.header, &r.binding, sizeof r.binding);
  return Store::commit(record, size);
}

Outcome bind(const Packet::Bind &request, Packet::BindReply &reply) {
  Record r;
  const bool present = load(r);
  if (request.reassign) {
    if (!present) return REFUSE(Unknown, "No Binding record to reassign");
    if (auto failure = reassign(r, request.role, request.serials[request.role]))
      return failure;
    if (!load(r)) return REFUSE(Storage, "Binding record lost");
  }
  compare(request.serials, present ? &r : nullptr, reply);
  return nullptr;
}

void disconnect() {
  seen = false;
  allMatched = false;
}

namespace {
// The Binding record is still the one the last BIND compared against.
bool current() {
  Record r;
  return seen && (load(r) ? r.header.crc32 : 0) == against;
}
} // namespace

bool matched() { return allMatched && current(); }

bool mirrors() {
  Record r;
  if (!load(r)) return false;
  const Subject subjects[] = {Subject::L, Subject::R};
  for (Subject subject : subjects) {
    Calibration::Header header;
    Calibration::Mirror mirror;
    const auto slot = Calibration::slot(Calibration::Kind::Mirror, subject);
    if (!Store::find(subject, header, mirror) ||
        !Calibration::plausible(mirror) ||
        std::memcmp(header.id, r.binding.records[size_t(slot)],
                    Calibration::ID_BYTES) != 0)
      return false;
  }
  return true;
}

Packet::Grant lifted() {
  if (Store::ignored()) return Packet::Grant::StoreIgnored;
  if (!current()) return Packet::Grant::NoBind;
  if (!allMatched) return Packet::Grant::BindMismatch;
  if (!mirrors()) return Packet::Grant::NoMirrorRecord;
  return Packet::Grant::Granted;
}

} // namespace Binding
