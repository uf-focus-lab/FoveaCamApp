// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <Protocol/Packet.h>

// The one disarm sequence and the host lease.
namespace Safety {

using Reason = Packet::System::Disarm;

// Stops playback, cancels captures, drops the trigger lines, drops the driver
// rail, parks the DAC at the bias and stops the filter clock.
void disarm(Reason reason);
// An acknowledged host request arrived: the lease runs Limits::LEASE_US from
// now.
void renew();
// Disarms on lease expiry or a refused DAC write, and pushes the state.
void tick();
Packet::System::State state();

} // namespace Safety
