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

// Control-plane line to stdout (printf-style), '\n'-terminated and flushed.
void emit(const char *fmt, ...) __attribute__((format(printf, 1, 2)));

} // namespace Sim
