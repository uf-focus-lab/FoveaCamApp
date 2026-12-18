// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <cstdint>

// The chip services below the firmware: reset cause, a word that survives
// resets, the hardware watchdog and a software restart. Teensy 4.0:
// src/Platform.cpp; host simulator: test/fw-sim/platform.cpp.
namespace Platform {

enum ResetCause : uint8_t {
  POWER = 1,    // power-on, the program button or an upload
  WATCHDOG = 2, // the hardware watchdog timed out
  SOFTWARE = 4, // restart()
  FAULT = 8,    // the core's fault handler restarted after a CPU fault
};

// Causes of the reset that started this run, a ResetCause mask.
uint8_t resetCause();
// Survives every reset except a power loss; 0 after power-on.
uint32_t retained();
void retain(uint32_t value);
// Starts the watchdog: a reset follows unless feed() runs within
// `timeout_ms`. It cannot be stopped.
void watchdogStart(uint32_t timeout_ms);
void watchdogFeed();
[[noreturn]] void restart();
// The CPU cycle counter, wrapping.
uint32_t cycles();
uint32_t cyclesPerUs();

} // namespace Platform
