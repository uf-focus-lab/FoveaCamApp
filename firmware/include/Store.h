// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <cstddef>
#include <cstdint>

#include <Protocol/Calibration.h>
#include <Protocol/Packet.h>

#include "Refusal.h"

// Calibration records in an append-and-compact log on StoreMedium.
//
// Each bank starts with a header (magic, generation, base revision, CRC);
// the valid bank with the newest generation is active. Records and deletions
// are appended as entries whose commit byte is written last, so a torn
// append is ignored. Compaction copies the live records to the other bank and
// writes its header last, so a torn compaction leaves the old bank active.
//
// The manifest lists the live records in log order, plus the records that
// failed their checks (skipped, reported as FAULT StoreRecord). Spec:
// docs/spec/controller/serial-protocol.md#store
namespace Store {

namespace L = Protocol::Limits;

// Entries the manifest can list: live records plus skipped ones.
constexpr uint8_t MANIFEST = 2 * L::STORE_RECORDS;

// Reads the medium unless `ignore`; then the manifest stays empty.
void load(bool ignore);
bool ignored();
uint32_t revision();
uint32_t digest();
uint8_t count();
const Packet::StoreEntry &entry(uint8_t index);
// Stored bytes of entry `index`: the record header then its payload.
uint16_t size(uint8_t index);
Outcome read(uint8_t index, uint16_t offset, uint8_t *out, uint8_t count);

// The payload of the live record of this kind and subject, when its status is
// Ok and its size is `size`.
bool find(Calibration::Kind kind, Calibration::Subject subject,
          Calibration::Header &header, void *payload, size_t size);
template <typename T>
bool find(Calibration::Subject subject, Calibration::Header &header,
          T &payload) {
  return find(T::KIND, subject, header, &payload, sizeof(T));
}

// Writes are refused (Busy) unless Safety::idle(): a flash write stalls the
// loop and masks the tick.
// Stores `record` (header then payload), replacing the live record of the
// same kind and subject.
Outcome commit(const uint8_t *record, uint16_t size);
// Removes every live record with this ID.
Outcome remove(const uint8_t (&id)[Calibration::ID_BYTES]);
// Empties the store.
Outcome format();

} // namespace Store
