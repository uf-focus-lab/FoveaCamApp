// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include "Store.h"

#include <cstring>

#include "Safety.h"
#include "StoreMedium.h"

namespace Store {

namespace {

using Calibration::Header;
using Calibration::Kind;
using Packet::RecordStatus;

constexpr uint32_t MAGIC = 0x31534346; // "FCS1"
constexpr uint8_t BLANK = 0xFF;
constexpr uint8_t COMMITTED = 0x00;
constexpr size_t MAX_BODY = L::STORE_RECORD_BYTES;

enum EntryType : uint8_t { RECORD = 1, DELETE = 2 };

#pragma pack(push, 1)
struct BankHeader {
  uint32_t magic;
  uint32_t generation;
  uint32_t revision;
  uint32_t crc;
};
// `state` is written last: BLANK until the entry is complete.
struct EntryHead {
  uint8_t state;
  uint8_t type; // EntryType
  uint16_t length;
  uint32_t revision;
  uint32_t crc; // over type, length, revision, then the body
};
#pragma pack(pop)
static_assert(sizeof(BankHeader) == 16);
static_assert(sizeof(EntryHead) == 12);

struct Slot {
  Packet::StoreEntry entry;
  uint32_t offset; // of the record bytes in the active bank
  uint16_t size;
};

Slot slots[MANIFEST];
uint8_t slotCount = 0;
bool ignoring = false;
int8_t active = -1;
uint32_t generation = 0;
uint32_t revision_ = 0;
uint32_t digest_ = 0;
uint32_t tail = 0;
// The space after the tail is not erased, or the log is damaged: the next
// write compacts first.
bool dirty = false;
uint8_t body[MAX_BODY];

uint32_t bankCrc(const BankHeader &h) {
  return Calibration::crc32(&h, offsetof(BankHeader, crc));
}

uint32_t entryCrc(const EntryHead &h, const uint8_t *data) {
  uint32_t state = Calibration::crc32Update(
      Calibration::crc32Begin(), &h.type,
      offsetof(EntryHead, crc) - offsetof(EntryHead, type));
  return Calibration::crc32End(Calibration::crc32Update(state, data, h.length));
}

bool readBank(uint8_t bank, BankHeader &h) {
  return StoreMedium::read(bank, 0, &h, sizeof h) && h.magic == MAGIC &&
         h.crc == bankCrc(h);
}

bool newer(uint32_t a, uint32_t b) { return int32_t(a - b) > 0; }

void selectBank() {
  active = -1;
  generation = 0;
  revision_ = 0;
  if (!StoreMedium::ready()) return;
  BankHeader h[StoreMedium::BANKS];
  bool ok[StoreMedium::BANKS];
  for (uint8_t b = 0; b < StoreMedium::BANKS; b++) ok[b] = readBank(b, h[b]);
  for (uint8_t b = 0; b < StoreMedium::BANKS; b++)
    if (ok[b] && (active < 0 || newer(h[b].generation, generation))) {
      active = int8_t(b);
      generation = h[b].generation;
      revision_ = h[b].revision;
    }
}

template <typename T> bool known(const Header &h, uint8_t &status) {
  if (h.kind != uint16_t(T::KIND)) return false;
  status = uint8_t(h.schema != T::SCHEMA      ? RecordStatus::UnknownSchema
                   : h.length == sizeof(T) ? RecordStatus::Ok
                                           : RecordStatus::BadLength);
  return true;
}

uint8_t classify(const uint8_t *bytes, uint16_t size, Header &h) {
  std::memset(&h, 0, sizeof h);
  if (size < sizeof(Header)) return uint8_t(RecordStatus::BadLength);
  std::memcpy(&h, bytes, sizeof h);
  if (h.length != size - sizeof(Header) || h.kind == uint16_t(Kind::None) ||
      h.subject > uint8_t(Calibration::Subject::Rig))
    return uint8_t(RecordStatus::BadLength);
  if (!Calibration::valid(h, bytes + sizeof(Header), h.length))
    return uint8_t(RecordStatus::BadCrc);
  uint8_t status = uint8_t(RecordStatus::UnknownSchema);
  known<Calibration::Mirror>(h, status) ||
      known<Calibration::Steering>(h, status) ||
      known<Calibration::Camera>(h, status) ||
      known<Calibration::Rig>(h, status) ||
      known<Calibration::Binding>(h, status);
  return status;
}

bool usable(const Slot &s) {
  return s.entry.status == uint8_t(RecordStatus::Ok) ||
         s.entry.status == uint8_t(RecordStatus::UnknownSchema);
}

void drop(uint8_t index) {
  for (uint8_t i = index; i + 1 < slotCount; i++) slots[i] = slots[i + 1];
  --slotCount;
}

void report(uint8_t index) {
  Safety::fault(Packet::FaultKind::StoreRecord, Packet::NO_LANE, revision_,
                int32_t(index));
}

void add(const Header &h, uint8_t status, uint32_t offset, uint16_t size) {
  const bool good = status == uint8_t(RecordStatus::Ok) ||
                    status == uint8_t(RecordStatus::UnknownSchema);
  if (good)
    for (uint8_t i = slotCount; i-- > 0;)
      if (usable(slots[i]) && slots[i].entry.header.kind == h.kind &&
          slots[i].entry.header.subject == h.subject)
        drop(i);
  if (slotCount == MANIFEST) {
    dirty = true;
    return report(slotCount);
  }
  Slot &s = slots[slotCount];
  s.entry.header = h;
  s.entry.status = status;
  s.offset = offset;
  s.size = size;
  if (!good) report(slotCount);
  ++slotCount;
}

void erase(const uint8_t *id) {
  for (uint8_t i = slotCount; i-- > 0;)
    if (usable(slots[i]) &&
        std::memcmp(slots[i].entry.header.id, id, Calibration::ID_BYTES) == 0)
      drop(i);
}

bool erased(uint32_t from) {
  const uint32_t end = StoreMedium::bankBytes();
  while (from < end) {
    const uint32_t n = end - from < sizeof body ? end - from : sizeof body;
    if (!StoreMedium::read(uint8_t(active), from, body, n)) return false;
    for (uint32_t i = 0; i < n; i++)
      if (body[i] != BLANK) return false;
    from += n;
  }
  return true;
}

// One entry of the log, in log order: `data` is its body.
void take(const EntryHead &e, uint32_t offset, const uint8_t *data) {
  if (newer(e.revision, revision_)) revision_ = e.revision;
  const bool intact = entryCrc(e, data) == e.crc;
  if (e.type == DELETE) {
    if (intact && e.length == Calibration::ID_BYTES)
      erase(data);
    else
      report(slotCount);
    return;
  }
  Header h;
  const uint8_t status =
      intact ? classify(data, e.length, h) : uint8_t(RecordStatus::BadCrc);
  if (!intact) {
    std::memset(&h, 0, sizeof h);
    if (e.length >= sizeof h) std::memcpy(&h, data, sizeof h);
  }
  add(h, status, offset, e.length);
}

void seal() {
  uint32_t state = Calibration::crc32Begin();
  for (uint8_t i = 0; i < slotCount; i++)
    state = Calibration::crc32Update(state, &slots[i].entry,
                                     sizeof(Packet::StoreEntry));
  digest_ = Calibration::crc32End(state);
}

void scanEntries() {
  const uint32_t end = StoreMedium::bankBytes();
  uint32_t at = sizeof(BankHeader);
  while (at + sizeof(EntryHead) <= end) {
    EntryHead e;
    if (!StoreMedium::read(uint8_t(active), at, &e, sizeof e)) break;
    if (e.state == BLANK) break;
    const bool fits = e.length <= MAX_BODY &&
                      e.length <= end - at - sizeof(EntryHead) &&
                      (e.type == RECORD || e.type == DELETE);
    if (!fits ||
        !StoreMedium::read(uint8_t(active), at + sizeof e, body, e.length)) {
      dirty = true;
      report(slotCount);
      break;
    }
    const uint32_t offset = at + sizeof e;
    at = offset + e.length;
    take(e, offset, body);
  }
  tail = at;
  if (!dirty && !erased(at)) dirty = true;
}

void scan() {
  slotCount = 0;
  dirty = false;
  tail = 0;
  selectBank();
  if (active >= 0 && !ignoring) scanEntries();
  if (active < 0) dirty = true;
  if (ignoring) slotCount = 0;
  seal();
}

uint8_t next() { return active < 0 ? 0 : uint8_t(1 - active); }

bool writeEntry(uint8_t bank, uint32_t at, EntryHead &e, const uint8_t *data,
                uint8_t state) {
  const uint16_t size = e.length;
  e.state = BLANK;
  e.crc = entryCrc(e, data);
  if (!StoreMedium::program(bank, at, &e, sizeof e) ||
      !StoreMedium::program(bank, at + sizeof e, data, size))
    return false;
  if (state != BLANK && !StoreMedium::program(bank, at, &state, 1)) return false;
  e.state = state;
  return true;
}

bool writeBank(uint8_t bank, uint32_t bankRevision) {
  BankHeader h{MAGIC, generation + 1, bankRevision, 0};
  h.crc = bankCrc(h);
  return StoreMedium::program(bank, 0, &h, sizeof h);
}

Outcome compact() {
  const uint8_t target = next();
  if (!StoreMedium::erase(target)) return REFUSE(Storage, "Store erase failed");
  uint32_t at = sizeof(BankHeader);
  for (uint8_t i = 0; i < slotCount; i++) {
    const Slot &s = slots[i];
    if (!usable(s)) continue;
    EntryHead e{BLANK, RECORD, s.size, revision_, 0};
    if (!StoreMedium::read(uint8_t(active), s.offset, body, s.size) ||
        !writeEntry(target, at, e, body, COMMITTED))
      return REFUSE(Storage, "Store compaction failed");
    at += sizeof(EntryHead) + s.size;
  }
  if (!writeBank(target, revision_))
    return REFUSE(Storage, "Store compaction failed");
  scan();
  return active == target ? nullptr : REFUSE(Storage, "Store compaction failed");
}

Outcome append(uint8_t type, const uint8_t *data, uint16_t size) {
  const uint32_t need = sizeof(EntryHead) + size;
  if (active < 0 || dirty || tail + need > StoreMedium::bankBytes()) {
    if (auto failure = compact()) return failure;
    if (tail + need > StoreMedium::bankBytes())
      return REFUSE(Full, "Store is full");
  }
  EntryHead e{BLANK, type, size, revision_ + 1, 0};
  if (!writeEntry(uint8_t(active), tail, e, data, COMMITTED)) {
    scan();
    return REFUSE(Storage, "Store write failed");
  }
  // The rest of the bank was blank when scanned; only this entry changed.
  take(e, tail + sizeof e, data);
  tail += need;
  seal();
  return nullptr;
}

const Slot *live(Kind kind, Calibration::Subject subject) {
  for (uint8_t i = 0; i < slotCount; i++)
    if (slots[i].entry.status == uint8_t(RecordStatus::Ok) &&
        slots[i].entry.header.kind == uint16_t(kind) &&
        slots[i].entry.header.subject == uint8_t(subject))
      return &slots[i];
  return nullptr;
}

} // namespace

void load(bool ignore) {
  ignoring = ignore;
  scan();
}

bool ignored() { return ignoring; }
uint32_t revision() { return ignoring ? 0 : revision_; }
uint32_t digest() { return digest_; }
uint8_t count() { return slotCount; }
const Packet::StoreEntry &entry(uint8_t index) { return slots[index].entry; }
uint16_t size(uint8_t index) { return slots[index].size; }

Outcome read(uint8_t index, uint16_t offset, uint8_t *out, uint8_t count) {
  if (index >= slotCount) return REFUSE(Range, "No such manifest entry");
  const Slot &s = slots[index];
  if (offset > s.size || count > s.size - offset)
    return REFUSE(Range, "Read past the record");
  if (count &&
      !StoreMedium::read(uint8_t(active), s.offset + offset, out, count))
    return REFUSE(Storage, "Store read failed");
  return nullptr;
}

bool find(Kind kind, Calibration::Subject subject, Header &header,
          void *payload, size_t size) {
  const Slot *s = live(kind, subject);
  if (!s || s->entry.header.length != size) return false;
  header = s->entry.header;
  return StoreMedium::read(uint8_t(active), s->offset + sizeof(Header),
                           payload, size);
}

Outcome commit(const uint8_t *record, uint16_t size) {
  if (!Safety::idle()) return REFUSE(Busy, "Store writes need the drivers off");
  if (ignoring) return REFUSE(Storage, "Store ignored; RELOAD first");
  if (!StoreMedium::ready()) return REFUSE(Storage, "Store unavailable");
  if (size > MAX_BODY) return REFUSE(Range, "Record too large");
  Header h;
  const uint8_t status = classify(record, size, h);
  if (status == uint8_t(RecordStatus::BadCrc))
    return REFUSE(Storage, "Record CRC mismatch");
  if (status == uint8_t(RecordStatus::BadLength))
    return REFUSE(Storage, "Record length does not match its header");
  uint8_t others = 0;
  for (uint8_t i = 0; i < slotCount; i++)
    if (usable(slots[i]) && !(slots[i].entry.header.kind == h.kind &&
                              slots[i].entry.header.subject == h.subject))
      ++others;
  if (others >= L::STORE_RECORDS) return REFUSE(Full, "Store holds the most records");
  return append(RECORD, record, size);
}

Outcome remove(const uint8_t (&id)[Calibration::ID_BYTES]) {
  if (!Safety::idle()) return REFUSE(Busy, "Store writes need the drivers off");
  if (ignoring) return REFUSE(Storage, "Store ignored; RELOAD first");
  bool found = false;
  for (uint8_t i = 0; i < slotCount; i++)
    found |= usable(slots[i]) && std::memcmp(slots[i].entry.header.id, id,
                                             Calibration::ID_BYTES) == 0;
  if (!found) return REFUSE(Unknown, "No record with this ID");
  return append(DELETE, id, Calibration::ID_BYTES);
}

Outcome format() {
  if (!Safety::idle()) return REFUSE(Busy, "Store writes need the drivers off");
  if (!StoreMedium::ready()) return REFUSE(Storage, "Store unavailable");
  const bool wasIgnoring = ignoring;
  ignoring = false;
  scan();
  ignoring = wasIgnoring;
  const uint8_t target = next();
  if (!StoreMedium::erase(target) || !writeBank(target, revision_ + 1)) {
    scan();
    return REFUSE(Storage, "Store format failed");
  }
  scan();
  return active == target ? nullptr : REFUSE(Storage, "Store format failed");
}

} // namespace Store
