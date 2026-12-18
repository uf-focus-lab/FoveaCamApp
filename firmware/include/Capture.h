// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, zhangyuxuan@ufl.edu
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <cstdint>

#include <Protocol/Packet.h>

#include "Refusal.h"

// Timed camera triggers and their EXPOSURE reports.
//
// The loop queues triggers in id order (append or replace from `first_id`;
// an empty packet drops the queued triggers from `first_id` on).
// The playback tick raises and drops the trigger lines at their times, the
// strobe interrupts latch each camera's exposure edges with the pose written
// at that moment, and the loop reports every trigger once: Ok, Late, Timeout,
// Cancelled or Disabled.
//
// Camera lines: `trigger` drives camera Line3; `strobe` reads camera Line2
// (open-drain ExposureActive) at Board::STROBE_ACTIVE_LEVEL while exposing.
namespace Capture {

// Attaches the strobe interrupts. Call once from setup(), after Board::init().
void init();

// Loop side.
Outcome enqueue(const Packet::TriggersHeader &header, const uint8_t *items,
                uint64_t now);
uint32_t tail();
uint16_t free();
// Triggers queued or in flight.
bool pending();
// Drops queued triggers, reporting each with `status`.
void cancelQueued(Protocol::Status status);
// Drops every trigger line and ends the triggers in flight with `status`.
void release(Protocol::Status status);
// New segments arrived for these cameras' lanes.
void resume(uint8_t cameras);
// Reports finished triggers and strobe timeouts.
void service(uint64_t now);

// Playback tick side. Handles every trigger edge due before `until`, waiting
// for the ones still ahead of the current time.
void tick(uint64_t until);
// A lane underran: its cameras' triggers fail as Cancelled until resume().
void suspend(uint8_t cameras);
// The longest DAC write delay seen by triggers in flight.
void lateWrite(uint32_t us);

} // namespace Capture
