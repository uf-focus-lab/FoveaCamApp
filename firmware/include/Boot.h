// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <Protocol/Packet.h>
#include <cstdint>

// What the previous run left behind, and the watchdog.
//
// Every run keeps a boot record (magic, boot count, how the run ended, the
// consecutive watchdog resets, what a fault or the watchdog warning
// interrupted, CRC) in the retained block, and writes how it ends before
// every reset it causes: a restart, a crash, a CPU fault, the watchdog
// warning, the bootloader handoff. A run that ended without a word, or no
// valid record, is judged by the reset status: power-on, a watchdog reset,
// the core's fault mark as a crash, and a requested restart as a crash when
// the record survived it, as the bootloader's when it did not. A crash or a
// fault restarts into safe mode once; any reset but a watchdog reset clears
// the watchdog count.
namespace Boot {

constexpr uint32_t WATCHDOG_TIMEOUT_MS = 2000;

// setup(), first: reads the reset status and the record, writes this run's,
// starts the watchdog and takes the fault vectors. `quiesce` runs first in
// the fault and watchdog paths, from any context.
void start(void (*quiesce)());
void feed();
// The host asked for the bootloader (the 134 baud upload request): the reset
// that follows is not ours.
void handoff();

// This run started from a watchdog reset.
bool fromWatchdog();
// Consecutive watchdog resets up to this run.
uint8_t watchdogResets();
void clearWatchdogResets();
// This run started from a crash.
bool safeMode();
Packet::DiagReport report();
void reportAlarm(uint32_t counts_per_us);

// Restarts into safe mode.
[[noreturn]] void restartSafe();
// Restarts normally.
[[noreturn]] void restart();
// Stops feeding the watchdog for good.
[[noreturn]] void hang();

} // namespace Boot
