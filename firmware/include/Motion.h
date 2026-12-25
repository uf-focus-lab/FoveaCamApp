// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <cstdint>

#include <Protocol/Packet.h>

#include "Dac.h"
#include "Refusal.h"

// Two lanes of queued cubic segments, one per mirror. The loop is the only
// writer of a lane's queue (append, halt, drop); the playback tick is the only
// reader. A replacement lowers the tail, rewrites the slots behind it and
// raises it again; the splice lead keeps the reader out of rewritten slots.
//
// A lane that runs out of segments at rest holds its pose. One that runs out
// while moving brakes and reports an underrun: at the acceleration cap in the
// baseline profile, with the guard's shaped brake in the lifted one. Every
// brake drops the lane's queue. What a REPEAT queues is no exception: a scan
// goes on as far as the host has repeated it.
namespace Motion {

// Loop side.
Outcome append(const Packet::SegmentsHeader &header, const uint8_t *items,
               uint64_t now);
Outcome repeat(const Packet::Repeat &request, uint64_t now);
Packet::LaneStatus status(uint8_t lane);
// Brakes both lanes from the last written pose and drops their queues.
void halt();
// Both lanes hold a pose with nothing queued.
bool atRest();
// Empties both lanes at rest on d = 0, as the DACs are after enable or park.
void reset();
// Completes the queue drops the tick requested when it braked.
void service();

// Playback tick side. Evaluates both lanes at tick time `t`.
void sample(uint64_t t, Dac::Pair &out, uint32_t (&seq)[Packet::LANES]);
// Brakes both lanes at tick time `t` from the pose the guard last admitted.
void brake(uint64_t t);

} // namespace Motion
