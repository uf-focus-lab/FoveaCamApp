// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#if !defined(FOVEA_HOST_SIM) && defined(FOVEA_STORE_EEPROM)
#include <Arduino.h>
#include <avr/eeprom.h>

#include "Boot.h"
#include "StoreMedium.h"

// The core's 1,080-byte EEPROM emulation, split into two banks.
namespace StoreMedium {

namespace {

constexpr uint32_t BANK = (E2END + 1) / BANKS;

bool inside(uint8_t bank, uint32_t offset, size_t size) {
  return bank < BANKS && offset <= BANK && size <= BANK - offset;
}

uint8_t *cell(uint8_t bank, uint32_t offset) {
  return reinterpret_cast<uint8_t *>(bank * BANK + offset);
}

} // namespace

bool ready() { return true; }

uint32_t bankBytes() { return BANK; }

bool read(uint8_t bank, uint32_t offset, void *out, size_t size) {
  if (!inside(bank, offset, size)) return false;
  auto *bytes = static_cast<uint8_t *>(out);
  for (size_t i = 0; i < size; i++) bytes[i] = eeprom_read_byte(cell(bank, offset + i));
  return true;
}

static bool put(uint8_t bank, uint32_t offset, uint8_t value) {
  if ((offset & 63) == 0) Boot::feed();
  eeprom_write_byte(cell(bank, offset), value);
  return eeprom_read_byte(cell(bank, offset)) == value;
}

bool program(uint8_t bank, uint32_t offset, const void *data, size_t size) {
  if (!inside(bank, offset, size)) return false;
  const auto *bytes = static_cast<const uint8_t *>(data);
  for (size_t i = 0; i < size; i++)
    if (!put(bank, offset + i, bytes[i])) return false;
  return true;
}

bool erase(uint8_t bank) {
  if (bank >= BANKS) return false;
  for (uint32_t at = 0; at < BANK; at++)
    if (!put(bank, at, 0xFF)) return false;
  return true;
}

} // namespace StoreMedium
#endif
