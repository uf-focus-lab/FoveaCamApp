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
// counted; any other reset clears the count.
namespace Boot {

constexpr uint32_t WATCHDOG_TIMEOUT_MS = 2000;

// setup(): reads the reset cause and the retained record, then starts the
// watchdog.
void start();
void feed();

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

} // namespace Boot
