// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include "Boot.h"

#include <Arduino.h>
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
  Platform::Frame stopped; // what a fault or the watchdog warning interrupted
};
static_assert(sizeof(Record) == Platform::RETAINED_WORDS * 4);

Record record{};
Packet::DiagReport found{};
void (*quiesceHook)() = nullptr;

uint32_t checksum(Record r) {
  r.crc = 0;
  return Calibration::crc32(&r, sizeof r);
}

bool decode(const uint32_t (&words)[Platform::RETAINED_WORDS], Record &out) {
  Record r;
  std::memcpy(&r, words, sizeof r);
  const bool valid = r.magic == MAGIC && r.zero == 0 && checksum(r) == r.crc &&
                     r.exit >= uint8_t(BootExit::Running) &&
                     r.exit <= uint8_t(BootExit::Watchdog);
  if (valid) out = r;
  return valid;
}

void persist(BootExit exit) {
  record.exit = uint8_t(exit);
  record.crc = checksum(record);
  uint32_t words[Platform::RETAINED_WORDS];
  std::memcpy(words, &record, sizeof words);
  if (Platform::writeRetained(words))
    found.copies |= Packet::KEPT;
  else
    found.copies &= ~Packet::KEPT;
}

// The record says how the previous run ended; without one, or when that run
// ended unrecorded, the reset status does. A record lost to a reset the
// firmware did not make is the bootloader's: it restarts the chip with the
// top of OCRAM in use.
ResetCause judge(BootExit exit, const Platform::ResetWords &w) {
  switch (exit) {
  case BootExit::Handoff: return ResetCause::Upload;
  case BootExit::Restart: return ResetCause::Restart;
  case BootExit::RestartSafe:
  case BootExit::Fault: return ResetCause::Crash;
  case BootExit::Watchdog: return ResetCause::Watchdog;
  case BootExit::None:
  case BootExit::Running: break;
  }
  if (w.srsr & Platform::SRSR_POR) return ResetCause::Power;
  if (w.srsr & (Platform::SRSR_WDOG | Platform::SRSR_WDOG3))
    return ResetCause::Watchdog;
  if (w.gpr5 == Platform::CORE_FAULT_MARK) return ResetCause::Crash;
  if (w.srsr & Platform::SRSR_SYSRESETREQ)
    return exit == BootExit::None ? ResetCause::Upload : ResetCause::Crash;
  return ResetCause::Power;
}

[[noreturn]] void end(BootExit exit) {
  persist(exit);
  Platform::restart();
}

[[noreturn]] void faulted(const Platform::Frame &frame) {
  if (quiesceHook) quiesceHook();
  record.stopped = frame;
  end(BootExit::Fault);
}

[[noreturn]] void starved(const Platform::Frame &frame) {
  if (quiesceHook) quiesceHook();
  record.stopped = frame;
  end(BootExit::Watchdog);
}

} // namespace

void start(void (*quiesce)()) {
  quiesceHook = quiesce;
  const Platform::ResetWords w = Platform::resetWords();
  found.srsr = w.srsr;
  found.gpr5 = w.gpr5;
  found.wrsr = w.wrsr;
  uint32_t words[Platform::RETAINED_WORDS];
  Platform::readRetained(words);
  std::memcpy(found.ram, words, sizeof found.ram);
  Record previous{};
  const bool valid = decode(words, previous);
  if (valid) {
    found.copies |= Packet::FOUND;
    found.stopped_pc = previous.stopped.pc;
    found.stopped_lr = previous.stopped.lr;
    found.stopped_psr = previous.stopped.psr;
    found.stopped_cfsr = previous.stopped.cfsr;
  }
  found.exit = uint8_t(valid ? BootExit(previous.exit) : BootExit::None);
  const ResetCause cause = judge(BootExit(found.exit), w);
  found.cause = uint8_t(cause);
  record = {MAGIC, valid ? previous.boot + 1 : 1, 0, 0, 0, 0, {}};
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
