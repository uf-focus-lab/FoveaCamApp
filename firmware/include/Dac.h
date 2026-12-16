// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, zhangyuxuan@ufl.edu
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <cstdint>

#include <Protocol/Packet.h>

#include "Refusal.h"

// The single entry to the mirror DACs. One owner drives them at a time: the
// host pose target, a periodic scan or a visit run. Every value written here
// passes the voltage envelope.
namespace Dac {

using Packet::Command::MirrorPosition;
using Owner = Packet::System::Owner;

// Both differential pairs centre on the configured bias.
bool inEnvelope(const MirrorPosition &pose);

Owner owner();

// Host pose target, latest wins. `now` commits it before returning; otherwise
// the next tick() does.
Outcome setPose(const MirrorPosition &left, const MirrorPosition &right,
                bool now);

// A playback takes the DAC from the pose owner. The first drive() always
// writes; until then the DAC holds what it last received.
void claim(Owner playback);
// Writes the pair if it changed. Publishes the new pair inside the final
// APPLY-edge critical section, before any strobe can observe it.
void drive(const MirrorPosition &left, const MirrorPosition &right);
// The playback ends: the last driven pair becomes the pose target.
void release();

// The pair last written to the DAC (the bias before the first write).
void committed(MirrorPosition &left, MirrorPosition &right);
// MCU time of the last committed change.
uint64_t lastMove();
// A playback pair failed the envelope and was not written; Safety disarms.
bool refusedWrite();

// After a MEMS re-init: the DAC sits at the bias; re-commit the owner's pair.
void reinit();
// Commits a pending pose target.
void tick();
// Back to an idle pose owner after a disarm.
void clear();

} // namespace Dac
