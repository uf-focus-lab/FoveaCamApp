// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <cstddef>
#include <cstdint>

// Persistent memory of the record store: two banks of bankBytes(), each
// erased as a whole to 0xFF. program() only ever targets erased bytes, or
// lowers a single 0xFF byte to 0x00. Every call returns false on failure.
//
// Backends, chosen at compile time: program flash (src/StoreFlash.cpp, the
// default), EEPROM emulation (src/StoreEeprom.cpp, FOVEA_STORE_EEPROM) and
// the simulator's memory image (test/fw-sim/store-medium.cpp).
namespace StoreMedium {

constexpr uint8_t BANKS = 2;

// False when the medium cannot be used; the store then stays empty.
bool ready();
uint32_t bankBytes();
bool read(uint8_t bank, uint32_t offset, void *out, size_t size);
bool program(uint8_t bank, uint32_t offset, const void *data, size_t size);
bool erase(uint8_t bank);

} // namespace StoreMedium
