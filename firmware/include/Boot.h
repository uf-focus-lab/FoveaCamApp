// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <cstdint>

// What the previous run left behind, and the watchdog.
//
// A crash restarts into safe mode once. Consecutive watchdog resets are
// counted; any other reset clears the count. A reset counts as a watchdog
// reset only when the hardware reports a watchdog timeout and the run before
// it had the watchdog running without handing over to the bootloader, so an
// upload or a power-on boots clean.
namespace Boot {

constexpr uint32_t WATCHDOG_TIMEOUT_MS = 2000;

// setup(): reads the reset cause and the retained record, then starts the
// watchdog.
void start();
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

// Restarts into safe mode.
[[noreturn]] void restartSafe();
// Restarts normally.
[[noreturn]] void restart();
// Stops feeding the watchdog for good: it resets the controller.
[[noreturn]] void hang();

} // namespace Boot
