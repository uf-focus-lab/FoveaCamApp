// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#if !defined(FOVEA_HOST_SIM) && !defined(FOVEA_STORE_EEPROM)
#include <Arduino.h>
#include <cstring>

#include "Boot.h"
#include "StoreMedium.h"

// Teensy 4.0 program flash, the eight 4 KiB sectors 0x601E8000-0x601EFFFF:
// the top of the region LittleFS_Program would use, below the EEPROM
// emulation (0x601F0000-0x601FEFFF) and the bootloader's restore image
// (0x601FF000). Bank 0 is 0x601E8000-0x601EBFFF, bank 1 0x601EC000-0x601EFFFF.
// Written through the core's EEPROM-emulation flash routines, which mask
// interrupts while the flash is busy.
extern "C" void eepromemu_flash_write(void *addr, const void *data,
                                      uint32_t len);
extern "C" void eepromemu_flash_erase_sector(void *addr);
extern "C" unsigned long _flashimagelen;

namespace StoreMedium {

namespace {

constexpr uint32_t FLASH_BASE = 0x60000000;
constexpr uint32_t REGION = 0x601E8000;
constexpr uint32_t SECTOR = 4096;
constexpr uint32_t BANK = 4 * SECTOR;
// Page programs wrap within 256 bytes; stay inside one aligned chunk.
constexpr uint32_t CHUNK = 128;

uint32_t address(uint8_t bank, uint32_t offset) {
  return REGION + bank * BANK + offset;
}

bool inside(uint8_t bank, uint32_t offset, size_t size) {
  return bank < BANKS && offset <= BANK && size <= BANK - offset;
}

} // namespace

bool ready() {
  return FLASH_BASE + uint32_t(&_flashimagelen) <= REGION;
}

uint32_t bankBytes() { return BANK; }

bool read(uint8_t bank, uint32_t offset, void *out, size_t size) {
  if (!ready() || !inside(bank, offset, size)) return false;
  std::memcpy(out, reinterpret_cast<const void *>(address(bank, offset)),
              size);
  return true;
}

FLASHMEM bool program(uint8_t bank, uint32_t offset, const void *data,
                      size_t size) {
  if (!ready() || !inside(bank, offset, size)) return false;
  const auto *bytes = static_cast<const uint8_t *>(data);
  uint32_t at = address(bank, offset);
  const uint32_t end = at + size;
  while (at < end) {
    uint32_t n = CHUNK - at % CHUNK;
    if (n > end - at) n = end - at;
    eepromemu_flash_write(reinterpret_cast<void *>(at), bytes, n);
    bytes += n;
    at += n;
  }
  return std::memcmp(reinterpret_cast<const void *>(address(bank, offset)),
                     data, size) == 0;
}

FLASHMEM bool erase(uint8_t bank) {
  if (!ready() || bank >= BANKS) return false;
  for (uint32_t s = 0; s < BANK; s += SECTOR) {
    Boot::feed();
    eepromemu_flash_erase_sector(reinterpret_cast<void *>(address(bank, s)));
  }
  const auto *p = reinterpret_cast<const uint32_t *>(address(bank, 0));
  for (uint32_t i = 0; i < BANK / 4; i++)
    if (p[i] != 0xFFFFFFFFu) return false;
  return true;
}

} // namespace StoreMedium
#endif
