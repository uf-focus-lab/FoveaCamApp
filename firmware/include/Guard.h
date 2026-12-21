// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <cstdint>

#include <Motion/Limits.h>
#include <Protocol/Packet.h>

// Arduino defines PI as a macro.
#pragma push_macro("PI")
#undef PI
#include <Motion/Mirror.h>
#pragma pop_macro("PI")

#include "Dac.h"

// The only path to the mirror DACs while the drivers are enabled.
//
// Every command is clamped into the safe envelope: the range, the step
// allowance from the previous write and, in the lifted profile, the tilt
// envelope. Lifted: every axis carries a bank of mirror models stepped every
// tick from the value actually written; a value is admitted when the mirror
// would stay inside the envelope if it were then held for good. Holding is
// always safe, so the admitted value nearest the command lies between the
// previous write and the command.
namespace Guard {

struct Decision {
  Packet::Profile profile;
  Packet::Grant grant;
};

// The profile ENABLE grants for a request. Granting lifted configures the
// models from the stored Mirror records; call it only while disarmed.
Decision decide(Packet::Profile requested);
// Starts guarding from the bias (d = 0 on every axis, mirrors at rest).
void arm(Decision decision);
Decision active();
// Filter clock setting of the last decision, Hz.
uint16_t filterHz();
// Arrival limits of the last decision.
const Motion::Limits &limits(uint8_t lane);

// Lifted brake of one axis: keep `keep` of the velocity for `half_us` (half
// a damped resonance period), then rest. The two velocity changes cancel
// each other's ringing at the recorded resonance.
struct Brake {
  float half_us;
  float keep;
};
Brake brake(uint8_t lane, uint8_t axis);

// Writes `next` clamped into the envelope after `elapsed_us` of tick time and
// returns the lanes it clamped, bit per lane; `next` returns what was written.
// Each clamp is reported as a Clamp fault.
uint8_t admit(Dac::Pair &next, uint32_t elapsed_us,
              const uint32_t (&seq)[Packet::LANES]);
// Advances the lifted models over the tick with the value last admitted.
void advance();
// The value last admitted per lane.
const Dac::Pair &last();
// Peak envelope use of a lane since the previous call with `reset`, 1/1000:
// the largest |tilt| guaranteed while each write was held.
uint16_t peak(uint8_t lane, bool reset);

namespace Lifted {

// Models per axis: the record's lowest, recorded and highest resonance.
constexpr int MODELS = Motion::Mirror::Bank::MODELS;

struct Axis {
  Motion::Mirror::Bank models;
  float gain;     // highest recorded gain, rad per d
  float envelope; // derated tilt limit, rad
  float detuning; // ringing of a resonance between two models over theirs
  float pipeline; // tilt the delay and filter content can still add, rad
  Brake brake;

  // Largest |tilt| from now on if `u` is written now and then held.
  float bound(float u) const;
};

const Axis &axis(uint8_t lane, uint8_t axis);

} // namespace Lifted

} // namespace Guard
