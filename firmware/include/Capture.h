// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, zhangyuxuan@ufl.edu
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <cstdint>

#include <Protocol/Packet.h>

#include "Refusal.h"

// Triggered C/L/R captures. Host requests queue FIFO and run one at a time;
// playback markers start immediately on any free camera set. Every capture
// runs the same trigger/strobe state machine and latches per-camera edges;
// the origin only selects where the result goes.
//
// Camera lines: `trigger` drives camera Line3; `strobe` reads camera Line2
// (open-drain ExposureActive). Exposure start/finish are the strobe becoming
// asserted/released at Board::STROBE_ACTIVE_LEVEL.
namespace Capture {

using Packet::Command::Microseconds;

enum class Origin : uint8_t { HOST, PERIODIC, VISIT };

// A playback marker: the table id (or visit id), marker index and cycle.
struct Marker {
  uint32_t source;
  uint8_t index;
  uint32_t cycle;
};

// Queues a host capture. Refused while a playback owns the cameras.
Outcome enqueue(Protocol::Sequence seq, const Packet::Command::Capture &request,
                Packet::Command::CaptureAccepted &accepted);

// Starts a marker capture now, or returns false when its cameras are busy.
bool start(Origin origin, const Marker &marker, uint8_t cameras,
           Microseconds pulse);

struct VisitTrigger {
  Marker marker;
  uint8_t cameras;
  Microseconds pulse;
};
enum class VisitStart { STARTED, BUSY, LATE };
// Arm an equal-offset group as a unit with a common trigger timestamp.
VisitStart startVisit(const VisitTrigger (&group)[2], uint8_t count,
                      Packet::Command::Timestamp latest);

bool camerasSupported(uint8_t cameras);

// Attaches the strobe ISRs. Call once from setup(), after Board::init().
void init();
void tick();
bool idle();
// Lowers all trigger lines and records any active pulse release.
void dropTriggers();
// Ends every capture and queued request; host requests are refused with
// `reason`, markers complete as CANCELLED.
void cancelAll(Outcome reason);

} // namespace Capture
