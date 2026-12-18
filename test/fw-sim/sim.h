// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The host HAL's control surface (hal.cpp): a simulated clock in ns, and
// interrupts dispatched on it at their NVIC priority. The firmware's playback
// tick (IntervalTimer) and the strobe pin interrupts run at their exact due
// times whenever the code that is running would be preempted on the MCU:
// between two instructions of the main loop, inside a lower-priority handler,
// or at the outermost interrupts() after a masked section.

#pragma once

#include <cstddef>
#include <cstdint>

namespace Sim {

// Serial port file descriptor (O_NONBLOCK): a pty master or a socket.
extern int serialFd;
// Simulated time one Serial.read() byte costs.
extern uint32_t serialByteNs;
// While false, Serial reads only bytes already taken from the fd.
extern bool serialRxOpen;
// While false the host is not reading: Serial has no room to write.
extern bool serialTxOpen;
// The host holds the port open (DTR).
extern bool serialDtr;
// The line coding baud rate the host set; 134 asks for the bootloader.
extern uint32_t serialBaud;

uint64_t nowNs();
uint64_t nowUs();
// Sets the clock without running interrupts (boot).
void setClock(uint64_t us);
// Moves the clock forward, running every interrupt that falls due on the way.
void advanceNs(uint64_t ns);
void advanceTo(uint64_t us);

// Sets an input pin's level at `us` and runs its pin interrupt then.
void scheduleEdge(uint64_t us, unsigned pin, uint8_t level);
void clearEdges();
uint8_t pinLevel(unsigned pin);

// The tick timer's nominal period and the number of times it ran.
uint64_t timerRuns();

// Observation hooks; nullptr to ignore.
// A pin write that changed the level (digitalWrite or fast GPIO).
extern void (*onPinWrite)(unsigned pin, uint8_t level);
// One decoded MEMS bus frame. `csMask` bit 0 = left bus (Board::dac[0]),
// bit 1 = right; 3 = the same word on both buses in one lockstep frame.
extern void (*onDacWord)(uint8_t csMask, const uint8_t *bytes, size_t len);
// Runs at every outermost interrupts().
extern void (*onIrqRestore)();
// analogWriteFrequency (`frequency`, value in Hz) or analogWrite (duty).
extern void (*onPwm)(unsigned pin, bool frequency, float value);

// --- Platform (platform.cpp) ---------------------------------------------------
// The cycle counter runs at the Teensy 4.0's 600 MHz on the simulated clock.
constexpr uint32_t CYCLES_PER_US = 600;
// Platform::ResetCause mask and the retained word the next boot sees.
extern uint8_t resetCause;
extern uint32_t retained;
// The watchdog: started, its timeout, and the longest gap between feeds.
bool watchdogRunning();
uint64_t watchdogTimeoutNs();
uint64_t watchdogMaxGapNs();
void watchdogResetGap();
// While true, an expired watchdog resets the controller.
extern bool watchdogEnforced;
// Called from advanceNs(): resets when the enforced watchdog expired.
void checkWatchdog();
// A controller reset with this cause. With a persistence file the state is
// saved there and the process exits with RESET_EXIT; otherwise it exits 0.
constexpr int RESET_EXIT = 3;
[[noreturn]] void reset(uint8_t cause);
// Loads the retained state and the store image from `path` (if present) and
// saves them there on reset().
void persist(const char *path);
void save(uint8_t cause);

// --- Store medium (store-medium.cpp) --------------------------------------------
namespace Medium {
constexpr uint32_t MAX_BANK = 16 * 1024;
constexpr uint32_t SECTOR = 4096;
// Bank size; 16 KiB like the flash backend unless set before the first use.
void configure(uint32_t bankBytes);
uint8_t *image();
uint32_t bankBytes();
// Power fails after this many more bytes are programmed or erased: the byte
// at the cut is left partly programmed (or garbage, mid-erase) and every
// later write fails until restore(). Negative: never.
void cutAfter(int64_t bytes);
void restore();
bool cut();
// Bytes programmed or erased since the start.
uint64_t written();
// Simulated cost of a sector erase and of a programmed byte, interrupts
// masked as on the Teensy.
extern uint32_t eraseNs, programByteNs;
// Runs before every program and erase call; nullptr to ignore.
extern void (*onWrite)();
} // namespace Medium

// --- Heap ---------------------------------------------------------------------
// operator new calls made by firmware code: inside loop(), the tick and the
// pin interrupts, outside Untracked sections.
uint64_t firmwareAllocations();
struct Firmware {
  Firmware();
  ~Firmware();
};
struct Untracked {
  Untracked();
  ~Untracked();
};

// Control-plane line to stdout (printf-style), '\n'-terminated and flushed.
void emit(const char *fmt, ...) __attribute__((format(printf, 1, 2)));

} // namespace Sim
