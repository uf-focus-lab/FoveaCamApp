// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <cstdint>

// The chip services below the firmware: the reset status words, retained
// storage, the watchdog, fault entry, the clock, a one-shot alarm and a
// software restart. Teensy 4.0: src/Platform.cpp; host simulator:
// test/fw-sim/platform.cpp.
namespace Platform {

// The reset status registers as the previous reset left them.
struct ResetWords {
  uint32_t srsr; // SRC_SRSR
  uint32_t gpr5; // SRC_GPR5
  uint16_t wrsr; // WDOG1_WRSR
};
constexpr uint32_t SRSR_POR = 1u << 0;
constexpr uint32_t SRSR_SYSRESETREQ = 1u << 1; // a requested restart or a lockup
constexpr uint32_t SRSR_WDOG = 1u << 4;
constexpr uint32_t SRSR_WDOG3 = 1u << 7;
constexpr uint16_t WRSR_TOUT = 1u << 1;
constexpr uint16_t WRSR_POR = 1u << 4;
// The core's fault handler writes this to SRC_GPR5 before it restarts.
constexpr uint32_t CORE_FAULT_MARK = 0x0BAD00F1;

// Sampled by the first call, which then clears SRSR and GPR5.
ResetWords resetWords();

// A block at the top of OCRAM that keeps its words across every reset while
// powered: startup neither copies nor clears it, a power cycle scrambles it.
constexpr unsigned RETAINED_WORDS = 8;
void readRetained(uint32_t (&out)[RETAINED_WORDS]);
// False when the block does not read back what was written.
bool writeRetained(const uint32_t (&words)[RETAINED_WORDS]);

// The context a fault or the watchdog warning interrupted: its stacked PC,
// LR and xPSR (IPSR = the exception it was in, 0 = the main loop), and the
// configurable fault status.
struct Frame {
  uint32_t pc, lr, psr, cfsr;
};

// The next byte the host sent, or -1.
int readSerial();
// Queues `size` bytes for the host. The caller made sure of the room.
void writeSerial(const uint8_t *data, size_t size);

// Starts the watchdog: unless feed() runs within `timeout_ms`, `warning`
// runs at the highest interrupt priority WATCHDOG_WARNING_MS before the
// hardware resets the chip. It cannot be stopped.
constexpr uint32_t WATCHDOG_WARNING_MS = 500;
void watchdogStart(uint32_t timeout_ms, void (*warning)(const Frame &));
void watchdogFeed();
// Routes CPU faults and unclaimed interrupts to `handler`.
void onFault(void (*handler)(const Frame &));
[[noreturn]] void restart();

// Microseconds since boot from the CPU cycle counter: uniform, independent
// of every interrupt. Callers mask interrupts and call it at least every few
// seconds (the tick does).
uint64_t microseconds();

// One-shot alarm on its own timer and interrupt: `callback` runs at
// `priority` once microseconds() reaches the time given to alarmAt(), or at most
// one microsecond before it. Returns the timer counts per microsecond, 0
// when the timer does not run (alarmAt() then does nothing).
uint32_t alarmStart(void (*callback)(), uint8_t priority);
// Replaces any pending alarm; a time already passed fires at once.
void alarmAt(uint64_t at_us, uint64_t now_us);
void alarmCancel();

// The CPU cycle counter, wrapping.
uint32_t cycles();
uint32_t cyclesPerUs();

} // namespace Platform
