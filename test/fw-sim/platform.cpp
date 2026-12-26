// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Host Platform: the chip state a reset leaves (reset status words, both
// retained copies) carried across reboots in the persistence file, a
// watchdog with its warning on the simulated clock, the fault vector, the
// one-shot alarm, restart() as a process exit, and the firmware heap counter.

#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <new>
#include <unistd.h>

#include <Arduino.h>

#include "Platform.h"

#include "sim.h"

Sim::Chip Sim::chip = [] {
  Sim::Chip c;
  c.srsr = Platform::SRSR_POR;
  c.wrsr = Platform::WRSR_POR;
  return c;
}();
bool Sim::ramSurvives = true;
bool Sim::watchdogEnforced = false;
bool Sim::watchdogWarningMasked = false;

namespace {

bool running = false;
uint64_t timeoutNs = 0, fedNs = 0, maxGapNs = 0;
void (*warning)(const Platform::Frame &) = nullptr;
void (*faultHandler)(const Platform::Frame &) = nullptr;
void (*alarmCallback)() = nullptr;
uint8_t alarmPriority = 0;
const char *persistPath = nullptr;
Platform::ResetWords sampledWords{};
bool sampled = false;

thread_local int firmwareDepth = 0;
thread_local int untrackedDepth = 0;
uint64_t allocations = 0;

constexpr uint32_t SAVED_MAGIC = 0x464D5333;

void note(uint64_t now) {
  if (now - fedNs > maxGapNs) maxGapNs = now - fedNs;
}

void scramble(uint32_t (&words)[Platform::RETAINED_WORDS]) {
  for (uint32_t &w : words) w = uint32_t(std::rand()) * 2654435761u + 1;
}

} // namespace

Platform::ResetWords Platform::resetWords() {
  if (!sampled) {
    sampled = true;
    sampledWords = {Sim::chip.srsr, Sim::chip.gpr5, Sim::chip.wrsr};
    Sim::chip.srsr = 0;
    Sim::chip.gpr5 = 0;
  }
  return sampledWords;
}

static_assert(sizeof Sim::chip.ram == Platform::RETAINED_WORDS * 4);

void Platform::readRetained(uint32_t (&out)[RETAINED_WORDS]) {
  std::memcpy(out, Sim::chip.ram, sizeof out);
}

bool Platform::writeRetained(const uint32_t (&in)[RETAINED_WORDS]) {
  std::memcpy(Sim::chip.ram, in, sizeof in);
  return true;
}

int Platform::readSerial() { return Serial.read(); }
void Platform::writeSerial(const uint8_t *data, size_t size) { Serial.write(data, size); }

void Platform::watchdogStart(uint32_t timeout_ms,
                             void (*warn)(const Platform::Frame &)) {
  running = true;
  warning = warn;
  timeoutNs = uint64_t(timeout_ms) * 1'000'000;
  fedNs = Sim::nowNs();
  maxGapNs = 0;
}

void Platform::watchdogFeed() {
  note(Sim::nowNs());
  fedNs = Sim::nowNs();
}

void Platform::onFault(void (*handler)(const Platform::Frame &)) {
  faultHandler = handler;
}

uint64_t Platform::microseconds() { return Sim::nowUs(); }

void Platform::restart() { Sim::reset(Sim::Reset::Restart); }

uint32_t Platform::alarmStart(void (*callback)(), uint8_t priority) {
  alarmCallback = callback;
  alarmPriority = priority;
  return 1000;
}

// Fires half a microsecond early, as the hardware may.
void Platform::alarmAt(uint64_t at_us, uint64_t now_us) {
  (void)now_us;
  const uint64_t at = at_us * 1000 > 500 ? at_us * 1000 - 500 : 0;
  Sim::alarm(at > Sim::nowNs() ? at : Sim::nowNs(), alarmPriority, alarmCallback);
}

void Platform::alarmCancel() { Sim::alarmCancel(); }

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
  if (!running || !watchdogEnforced) return;
  const uint64_t starved = Sim::nowNs() - fedNs;
  if (!watchdogWarningMasked && warning &&
      starved > timeoutNs - uint64_t(Platform::WATCHDOG_WARNING_MS) * 1'000'000)
    warning({Sim::WARNING_PC, 0, 0, 0});
  if (starved > timeoutNs) Sim::reset(Reset::Watchdog);
}

void Sim::fault(uint32_t pc) {
  if (faultHandler) faultHandler({pc, 0, 0, 0});
  std::fprintf(stderr, "no fault handler\n");
  std::exit(1);
}

void Sim::save(Reset kind) {
  switch (kind) {
  case Reset::Restart: chip.srsr |= Platform::SRSR_SYSRESETREQ; break;
  case Reset::Watchdog:
    chip.srsr |= Platform::SRSR_WDOG;
    chip.wrsr = Platform::WRSR_TOUT;
    break;
  case Reset::Power:
    chip = Chip{};
    chip.srsr = Platform::SRSR_POR;
    chip.wrsr = Platform::WRSR_POR;
    scramble(chip.ram);
    break;
  case Reset::Bootloader:
    chip.srsr |= Platform::SRSR_SYSRESETREQ;
    scramble(chip.ram);
    break;
  }
  if (!ramSurvives) scramble(chip.ram);
  if (!persistPath) return;
  Untracked untracked;
  FILE *f = std::fopen(persistPath, "wb");
  if (!f) return;
  std::fwrite(&SAVED_MAGIC, sizeof SAVED_MAGIC, 1, f);
  std::fwrite(&chip, sizeof chip, 1, f);
  std::fwrite(Medium::image(), 1, 2 * Medium::MAX_BANK, f);
  std::fclose(f);
}

void Sim::persist(const char *path) {
  persistPath = path;
  FILE *f = std::fopen(path, "rb");
  if (!f) return;
  uint32_t magic = 0;
  Chip saved;
  if (std::fread(&magic, sizeof magic, 1, f) == 1 && magic == SAVED_MAGIC &&
      std::fread(&saved, sizeof saved, 1, f) == 1) {
    chip = saved;
    std::fread(Medium::image(), 1, 2 * Medium::MAX_BANK, f);
  }
  std::fclose(f);
}

void Sim::reset(Reset kind) {
  std::fflush(stdout);
  save(kind);
  Sim::emit("reset %u", unsigned(kind));
  if (persistPath) ::_exit(RESET_EXIT);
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
