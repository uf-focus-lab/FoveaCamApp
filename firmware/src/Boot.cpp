// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include "Boot.h"

#include <Arduino.h>
#include <cstddef>
#include <cstring>

#include "Platform.h"

namespace Boot {

namespace {

using Packet::BootExit;
using Packet::ResetCause;

constexpr uint32_t MAGIC = 0x544F4F42; // "BOOT"

struct Record {
  uint32_t magic;
  uint32_t boot;
  uint8_t exit; // BootExit
  uint8_t resets;
  uint16_t zero;
  uint32_t crc;
};
static_assert(sizeof(Record) == Platform::RETAINED_WORDS * 4);

Record record{};
Packet::DiagReport found{};
void (*quiesceHook)() = nullptr;

uint32_t checksum(const Record &r) {
  return Calibration::crc32(&r, offsetof(Record, crc));
}

bool decode(const uint32_t (&words)[Platform::RETAINED_WORDS], Record &out) {
  std::memcpy(&out, words, sizeof out);
  return out.magic == MAGIC && out.zero == 0 && checksum(out) == out.crc &&
         out.exit >= uint8_t(BootExit::Running) &&
         out.exit <= uint8_t(BootExit::Watchdog);
}

void persist(BootExit exit) {
  record.exit = uint8_t(exit);
  record.crc = checksum(record);
  uint32_t words[Platform::RETAINED_WORDS];
  std::memcpy(words, &record, sizeof words);
  uint8_t kept = 0;
  if (Platform::writeRetained(Platform::SNVS, words)) kept |= Packet::KEPT_SNVS;
  if (Platform::writeRetained(Platform::RAM, words)) kept |= Packet::KEPT_RAM;
  found.copies = uint8_t((found.copies & ~(Packet::KEPT_SNVS | Packet::KEPT_RAM)) |
                         kept);
}

ResetCause judge(BootExit exit, const Platform::ResetWords &w) {
  switch (exit) {
  case BootExit::None: return ResetCause::Power;
  case BootExit::Handoff: return ResetCause::Upload;
  case BootExit::Restart: return ResetCause::Restart;
  case BootExit::RestartSafe:
  case BootExit::Fault: return ResetCause::Crash;
  case BootExit::Watchdog: return ResetCause::Watchdog;
  case BootExit::Running: break;
  }
  if (w.srsr & (Platform::SRSR_WDOG | Platform::SRSR_WDOG3))
    return ResetCause::Watchdog;
  if (w.gpr5 == Platform::CORE_FAULT_MARK ||
      (w.srsr & Platform::SRSR_SYSRESETREQ))
    return ResetCause::Crash;
  return ResetCause::Power;
}

[[noreturn]] void end(BootExit exit) {
  persist(exit);
  Platform::restart();
}

[[noreturn]] void faulted() {
  if (quiesceHook) quiesceHook();
  end(BootExit::Fault);
}

[[noreturn]] void starved() {
  if (quiesceHook) quiesceHook();
  end(BootExit::Watchdog);
}

} // namespace

void start(void (*quiesce)()) {
  quiesceHook = quiesce;
  const Platform::ResetWords w = Platform::resetWords();
  found.srsr = w.srsr;
  found.gpr5 = w.gpr5;
  found.wrsr = w.wrsr;
  uint32_t snvs[Platform::RETAINED_WORDS], ram[Platform::RETAINED_WORDS];
  Platform::readRetained(Platform::SNVS, snvs);
  Platform::readRetained(Platform::RAM, ram);
  std::memcpy(found.snvs, snvs, sizeof snvs);
  std::memcpy(found.ram, ram, sizeof ram);
  Record previous{}, r;
  bool valid = false;
  if (decode(snvs, r)) {
    found.copies |= Packet::FOUND_SNVS;
    previous = r;
    valid = true;
  }
  if (decode(ram, r)) {
    found.copies |= Packet::FOUND_RAM;
    if (!valid || int32_t(r.boot - previous.boot) > 0) previous = r;
    valid = true;
  }
  found.exit = uint8_t(valid ? BootExit(previous.exit) : BootExit::None);
  const ResetCause cause = judge(BootExit(found.exit), w);
  found.cause = uint8_t(cause);
  record = {MAGIC, valid ? previous.boot + 1 : 1, 0, 0, 0, 0};
  if (cause == ResetCause::Watchdog)
    record.resets = previous.resets < UINT8_MAX ? previous.resets + 1 : UINT8_MAX;
  found.watchdog_resets = record.resets;
  found.boot = record.boot;
  persist(BootExit::Running);
  Platform::onFault(faulted);
  Platform::watchdogStart(WATCHDOG_TIMEOUT_MS, starved);
}

void feed() { Platform::watchdogFeed(); }

void handoff() {
  if (record.exit != uint8_t(BootExit::Running)) return;
  persist(BootExit::Handoff);
}

bool fromWatchdog() { return found.cause == uint8_t(ResetCause::Watchdog); }

uint8_t watchdogResets() { return record.resets; }

void clearWatchdogResets() {
  record.resets = 0;
  persist(BootExit(record.exit));
}

bool safeMode() { return found.cause == uint8_t(ResetCause::Crash); }

Packet::DiagReport report() {
  Packet::DiagReport out = found;
  out.watchdog_resets = record.resets;
  return out;
}

void reportAlarm(uint32_t counts_per_us) {
  found.alarm_counts_per_us = counts_per_us;
}

void restartSafe() { end(BootExit::RestartSafe); }

void restart() { end(BootExit::Restart); }

void hang() {
  while (true) delayMicroseconds(1000);
}

} // namespace Boot
