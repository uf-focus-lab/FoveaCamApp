// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <Protocol/Packet.h>

#include "Guard.h"

// The power sequence, the host lease and fault reporting.
//
// Enable: bias on every DAC channel, then the filter clock at the granted
// profile's setting, then the driver rail after POWER_SETTLE_US, so the clock
// changes only with the outputs parked and the rail down. Disarm: brake both
// lanes to rest, drop the trigger lines and the rail, then park the DACs at
// the bias and stop the filter clock at the baseline setting after
// POWER_SETTLE_US. A crash drops the rail at once and also returns the clock
// to the baseline setting.
namespace Safety {

using Reason = Packet::Disarm;

constexpr uint32_t POWER_SETTLE_US = 1000;
// A brake that has not reached rest by then is cut short.
constexpr uint32_t BRAKE_TIMEOUT_US = 20'000;
// Shortest interval between two FAULT pushes of one kind and lane.
constexpr uint32_t FAULT_PUSH_INTERVAL_US = 10'000;

// Playback may write the DACs.
bool armed();
// The driver rail is raised.
bool enabled();
// Neither powering up nor disarming.
bool settled();
// Drivers off, no power sequence running and no trigger in flight: the only
// state that may write the store or run a diagnostic.
bool idle();
// The running ENABLE's decision; baseline while the drivers are off.
Guard::Decision profile();
// Filter cut-off the filter clock is set to, Hz.
uint16_t filterHz();
Reason lastDisarm();

// ENABLE. The reply follows when the sequence completes.
void enable(Protocol::Sequence seq, const Packet::Enable &request);
// `reply` names an ENABLE request answered when the drivers are off.
void disarm(Reason reason, Protocol::Sequence reply = 0);
// setup(): the disarm reason the previous run left.
void boot();
// Drops the rail and the trigger lines at once.
void crash();

// An acknowledged request arrived: the lease runs Limits::LEASE_US from now.
void renew();
// Any priority. Repeats coalesce per kind and lane until pushed. `at` is the
// time of the event, now when 0.
void fault(Packet::FaultKind kind, uint8_t lane, uint32_t seq, int32_t value,
           uint64_t at = 0);
// Any priority: the loop disarms for `reason` on its next pass.
void request(Reason reason);

// Loop: lease, power sequence, fault pushes.
void service(uint64_t now);

} // namespace Safety
