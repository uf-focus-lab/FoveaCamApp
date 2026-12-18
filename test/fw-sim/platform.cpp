// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Host Platform: reset cause and retained word set by the test, a watchdog
// on the simulated clock, restart() as a process exit, persistence of the
// retained state and the store image across those exits, and the firmware
// heap counter.

#include <cstdio>
#include <cstdlib>
#include <new>
#include <unistd.h>

#include "Platform.h"

#include "sim.h"

uint8_t Sim::resetCause = Platform::POWER;
uint32_t Sim::retained = 0;
bool Sim::watchdogEnforced = false;

namespace {

bool running = false;
uint64_t timeoutNs = 0, fedNs = 0, maxGapNs = 0;
const char *persistPath = nullptr;

thread_local int firmwareDepth = 0;
thread_local int untrackedDepth = 0;
uint64_t allocations = 0;

struct Saved {
  uint32_t magic;
  uint8_t cause;
  uint32_t retained;
};
constexpr uint32_t SAVED_MAGIC = 0x464D5331;

void note(uint64_t now) {
  if (now - fedNs > maxGapNs) maxGapNs = now - fedNs;
}

} // namespace

uint8_t Platform::resetCause() { return Sim::resetCause; }
uint32_t Platform::retained() { return Sim::retained; }
void Platform::retain(uint32_t value) { Sim::retained = value; }

void Platform::watchdogStart(uint32_t timeout_ms) {
  running = true;
  timeoutNs = uint64_t(timeout_ms) * 1'000'000;
  fedNs = Sim::nowNs();
  maxGapNs = 0;
}

void Platform::watchdogFeed() {
  note(Sim::nowNs());
  fedNs = Sim::nowNs();
}

void Platform::restart() { Sim::reset(Platform::SOFTWARE); }

uint32_t Platform::cycles() {
  return uint32_t(Sim::nowNs() * Sim::CYCLES_PER_US / 1000);
}
uint32_t Platform::cyclesPerUs() { return Sim::CYCLES_PER_US; }

bool Sim::watchdogRunning() { return running; }
uint64_t Sim::watchdogTimeoutNs() { return timeoutNs; }
uint64_t Sim::watchdogMaxGapNs() {
  note(Sim::nowNs());
  return maxGapNs;
}
void Sim::watchdogResetGap() {
  maxGapNs = 0;
  fedNs = Sim::nowNs();
}

void Sim::checkWatchdog() {
  if (running && watchdogEnforced && Sim::nowNs() - fedNs > timeoutNs)
    Sim::reset(Platform::WATCHDOG);
}

void Sim::save(uint8_t cause) {
  if (!persistPath) return;
  Untracked untracked;
  FILE *f = std::fopen(persistPath, "wb");
  if (!f) return;
  const Saved s{SAVED_MAGIC, cause, Sim::retained};
  std::fwrite(&s, sizeof s, 1, f);
  std::fwrite(Medium::image(), 1, 2 * Medium::MAX_BANK, f);
  std::fclose(f);
}

void Sim::persist(const char *path) {
  persistPath = path;
  FILE *f = std::fopen(path, "rb");
  if (!f) return;
  Saved s{};
  if (std::fread(&s, sizeof s, 1, f) == 1 && s.magic == SAVED_MAGIC) {
    Sim::resetCause = s.cause;
    Sim::retained = s.retained;
    std::fread(Medium::image(), 1, 2 * Medium::MAX_BANK, f);
  }
  std::fclose(f);
}

void Sim::reset(uint8_t cause) {
  std::fflush(stdout);
  if (persistPath) {
    save(cause);
    Sim::emit("reset %u", unsigned(cause));
    ::_exit(RESET_EXIT);
  }
  Sim::emit("reset %u", unsigned(cause));
  std::exit(0);
}

// --- Heap -----------------------------------------------------------------------

uint64_t Sim::firmwareAllocations() { return allocations; }
Sim::Firmware::Firmware() { ++firmwareDepth; }
Sim::Firmware::~Firmware() { --firmwareDepth; }
Sim::Untracked::Untracked() { ++untrackedDepth; }
Sim::Untracked::~Untracked() { --untrackedDepth; }

namespace {
void *allocate(std::size_t size) {
  if (firmwareDepth > 0 && untrackedDepth == 0) ++allocations;
  if (void *p = std::malloc(size ? size : 1)) return p;
  throw std::bad_alloc();
}
} // namespace

void *operator new(std::size_t size) { return allocate(size); }
void *operator new[](std::size_t size) { return allocate(size); }
void *operator new(std::size_t size, const std::nothrow_t &) noexcept {
  if (firmwareDepth > 0 && untrackedDepth == 0) ++allocations;
  return std::malloc(size ? size : 1);
}
void *operator new[](std::size_t size, const std::nothrow_t &) noexcept {
  if (firmwareDepth > 0 && untrackedDepth == 0) ++allocations;
  return std::malloc(size ? size : 1);
}
void operator delete(void *p) noexcept { std::free(p); }
void operator delete[](void *p) noexcept { std::free(p); }
void operator delete(void *p, std::size_t) noexcept { std::free(p); }
void operator delete[](void *p, std::size_t) noexcept { std::free(p); }
