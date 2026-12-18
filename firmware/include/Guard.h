// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <cstdint>

#include <Protocol/Packet.h>

#include "Dac.h"

// The only path to the mirror DACs while the drivers are enabled.
namespace Guard {

struct Decision {
  Packet::Profile profile;
  Packet::Grant grant;
};

// The profile ENABLE grants for a request. Lifted is never granted yet:
// when every input of the grant rule holds the reason is Unsupported.
Decision decide(Packet::Profile requested);
// Starts guarding from the bias (d = 0 on every axis).
void arm(Decision decision);
Decision active();

enum class Verdict : uint8_t {
  Admitted,
  Step,  // a step above the allowance was cut to it
  Range, // a value outside the range was cut to it
};

// Writes `next` when it lies within the range and within the step allowance
// of the previous write after `elapsed_us` of tick time; otherwise writes the
// admissible value closest to it. `next` returns what was written.
Verdict admit(Dac::Pair &next, uint32_t elapsed_us,
              const uint32_t (&seq)[Packet::LANES]);
// The value last admitted per lane.
const Dac::Pair &last();

} // namespace Guard
