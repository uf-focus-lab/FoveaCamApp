// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Host StoreMedium: NOR-flash semantics on a memory image (programming only
// clears bits, erase sets a bank to 0xFF sector by sector), a simulated cost
// with interrupts masked, and a power cut after any number of bytes.

#include <Arduino.h>
#include <cstring>

#include "Boot.h"
#include "StoreMedium.h"

#include "sim.h"

namespace {

uint8_t memory[2 * Sim::Medium::MAX_BANK];
uint32_t bank = Sim::Medium::MAX_BANK;
int64_t budget = -1;
bool off = false;
uint64_t total = 0;
uint64_t readTotal = 0;
uint32_t garbage = 0x2545F491;

uint8_t noise() {
  garbage ^= garbage << 13;
  garbage ^= garbage >> 17;
  garbage ^= garbage << 5;
  return uint8_t(garbage);
}

bool init() {
  static bool done = [] {
    std::memset(memory, 0xFF, sizeof memory);
    return true;
  }();
  return done;
}
const bool initialised = init();

// Spends one byte of the power budget; false once the power is gone.
bool spend() {
  if (off) return false;
  if (budget == 0) {
    off = true;
    return false;
  }
  if (budget > 0) --budget;
  ++total;
  return true;
}

bool inside(uint8_t b, uint32_t offset, size_t size) {
  return b < StoreMedium::BANKS && offset <= bank && size <= bank - offset;
}

void cost(uint64_t ns) {
  noInterrupts();
  Sim::advanceNs(ns);
  interrupts();
}

} // namespace

uint32_t Sim::Medium::eraseNs = 30'000'000;
uint32_t Sim::Medium::programByteNs = 2'000;
void (*Sim::Medium::onWrite)() = nullptr;

void Sim::Medium::configure(uint32_t bankBytes) {
  bank = bankBytes <= MAX_BANK ? bankBytes : MAX_BANK;
}
uint8_t *Sim::Medium::image() {
  (void)initialised;
  return memory;
}
uint32_t Sim::Medium::bankBytes() { return bank; }
void Sim::Medium::cutAfter(int64_t bytes) {
  budget = bytes;
  off = false;
}
void Sim::Medium::restore() {
  budget = -1;
  off = false;
}
bool Sim::Medium::cut() { return off; }
uint64_t Sim::Medium::written() { return total; }
uint64_t Sim::Medium::readBytes() { return readTotal; }

bool StoreMedium::ready() { return true; }

uint32_t StoreMedium::bankBytes() { return bank; }

bool StoreMedium::read(uint8_t b, uint32_t offset, void *out, size_t size) {
  if (!inside(b, offset, size)) return false;
  readTotal += size;
  std::memcpy(out, memory + b * Sim::Medium::MAX_BANK + offset, size);
  return true;
}

bool StoreMedium::program(uint8_t b, uint32_t offset, const void *data,
                          size_t size) {
  if (Sim::Medium::onWrite) Sim::Medium::onWrite();
  if (!inside(b, offset, size)) return false;
  const auto *bytes = static_cast<const uint8_t *>(data);
  uint8_t *at = memory + b * Sim::Medium::MAX_BANK + offset;
  cost(uint64_t(Sim::Medium::programByteNs) * size);
  for (size_t i = 0; i < size; i++) {
    if (!spend()) {
      if (i < size) at[i] &= bytes[i] | noise();
      return false;
    }
    at[i] &= bytes[i];
  }
  return std::memcmp(at, bytes, size) == 0;
}

bool StoreMedium::erase(uint8_t b) {
  if (Sim::Medium::onWrite) Sim::Medium::onWrite();
  if (b >= BANKS) return false;
  uint8_t *base = memory + b * Sim::Medium::MAX_BANK;
  for (uint32_t s = 0; s < bank; s += Sim::Medium::SECTOR) {
    Boot::feed();
    cost(Sim::Medium::eraseNs);
    const uint32_t end = s + Sim::Medium::SECTOR < bank ? s + Sim::Medium::SECTOR : bank;
    for (uint32_t i = s; i < end; i++) {
      if (!spend()) {
        for (uint32_t j = s; j < end; j++) base[j] = noise();
        return false;
      }
      base[i] = 0xFF;
    }
  }
  return true;
}
