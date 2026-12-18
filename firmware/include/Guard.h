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
// Lifted profile: every axis carries a bank of mirror models stepped every
// tick from the value actually written. A value is written only when the
// mirror would stay inside the envelope if that value were then held for
// good; otherwise the lane keeps its previous value. Holding is always safe,
// so a held lane needs no further check.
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

enum class Verdict : uint8_t {
  Admitted,
  Step,     // a step above the allowance was cut to it
  Envelope, // a lane kept its previous value (lifted)
  Range,    // a value outside the range was cut to it
};

struct Result {
  Verdict verdict;
  uint8_t held; // bit per lane kept on its previous value by the envelope
};

// Writes `next` when it lies within the range and within the step allowance
// of the previous write after `elapsed_us` of tick time; otherwise writes the
// admissible value closest to it. In the lifted profile a lane whose value
// would leave the envelope keeps its previous value. `next` returns what was
// written.
Result admit(Dac::Pair &next, uint32_t elapsed_us,
             const uint32_t (&seq)[Packet::LANES]);
// Advances the lifted models over the tick with the value last admitted.
void advance();
// The value last admitted per lane.
const Dac::Pair &last();
// Peak envelope use of a lane since the previous call with `reset`, 1/1000.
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
