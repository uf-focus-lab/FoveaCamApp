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
// Every command is clamped to the lane's range. Baseline: then to the step
// allowance from the previous write. Lifted: every axis carries a bank of
// mirror models stepped every tick from the value actually written, and a
// command is written unchanged while the guard could still rescue the
// mirror afterwards: hold the command, or go back to the last value it could
// hold (its rest), from the next tick on, with the tilt never leaving the
// envelope. Otherwise the guard writes the value nearest the command from
// which going back to the rest still rescues it.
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
// the largest bound of a rescue the guard relied on.
uint16_t peak(uint8_t lane, bool reset);

namespace Lifted {

// Models per axis, their resonances spread evenly over the record's bounds.
constexpr int MODELS = Motion::Mirror::Bank::MODELS;
// Writes the bound looks back over: the driver filter must forget a write
// within them.
constexpr int SPAN_MAX = 128;

// Tilt is in d of static travel (tilt over the mirror's own gain), without
// the delay: the delay only shifts the swing in time.
struct Axis {
  Motion::Mirror::Bank models;
  float envelope;        // largest |tilt|, d
  float range;           // largest value a rescue may hold, d
  float detuning;        // ringing of a resonance between two models over theirs
  float omega;           // highest resonance, rad/µs
  float tail[SPAN_MAX];  // µs of drive a write j ticks old has yet to deliver
  int span;              // writes the bound looks back over
  float forgotten;       // what older writes can still deliver, d·µs
  float history[SPAN_MAX]; // past writes, newest at `newest`
  int newest;
  float rest;            // the value the guard can hold from the next tick on
  Brake brake;

  // `u` within the range, the value a rescue from it holds.
  float holdable(float u) const;
  // Largest |tilt| from now on if `u` is written now and `r` held after it.
  float bound(float u, float r) const;
  // The written value nearest `command` the guard can still rescue; `used`
  // returns the bound of that rescue.
  int32_t admit(int32_t command, float &used);
  void advance(float written);
  void reset();
};

const Axis &axis(uint8_t lane, uint8_t axis);

} // namespace Lifted

} // namespace Guard
