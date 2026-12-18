// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include "Guard.h"
#include "Binding.h"
#include "Safety.h"

namespace Guard {

namespace {

namespace L = Protocol::Limits;

Decision current{Packet::Profile::Baseline, Packet::Grant::NotRequested};
Dac::Pair admitted{};
bool written = false;

int32_t clamp(int32_t v, int32_t bound) {
  return v > bound ? bound : v < -bound ? -bound : v;
}

uint32_t allowance(uint32_t elapsed_us) {
  const uint64_t slew = uint64_t(L::SLEW_D_PER_MS) * elapsed_us / 1000 + 1;
  return slew < L::STEP_PER_TICK_D ? uint32_t(slew) : L::STEP_PER_TICK_D;
}

} // namespace

Decision decide(Packet::Profile requested) {
  if (requested != Packet::Profile::Lifted)
    return {Packet::Profile::Baseline, Packet::Grant::NotRequested};
  const Packet::Grant grant = Binding::lifted();
  return {Packet::Profile::Baseline,
          grant == Packet::Grant::Granted ? Packet::Grant::Unsupported : grant};
}

void arm(Decision decision) {
  current = decision;
  admitted = {};
  written = false;
}

Decision active() { return current; }

const Dac::Pair &last() { return admitted; }

Verdict admit(Dac::Pair &next, uint32_t elapsed_us,
              const uint32_t (&seq)[Packet::LANES]) {
  const int32_t step = int32_t(allowance(elapsed_us));
  Verdict verdict = Verdict::Admitted;
  for (uint8_t lane = 0; lane < Packet::LANES; lane++) {
    int16_t *axes[2] = {&next.lane[lane].x, &next.lane[lane].y};
    const int16_t from[2] = {admitted.lane[lane].x, admitted.lane[lane].y};
    for (int axis = 0; axis < 2; axis++) {
      const int32_t requested = *axes[axis];
      int32_t value = clamp(requested, L::D_MAX);
      if (value != requested) {
        verdict = Verdict::Range;
        Safety::fault(Packet::FaultKind::RefusedWrite, lane, seq[lane],
                      requested);
      }
      const int32_t delta = value - from[axis];
      if (delta > step || delta < -step) {
        if (verdict == Verdict::Admitted) verdict = Verdict::Step;
        Safety::fault(Packet::FaultKind::RefusedWrite, lane, seq[lane], delta);
        value = from[axis] + clamp(delta, step);
      }
      *axes[axis] = int16_t(value);
    }
  }
  const bool changed = !written || !(next.lane[0] == admitted.lane[0]) ||
                       !(next.lane[1] == admitted.lane[1]);
  admitted = next;
  if (changed) {
    Dac::write(next, seq);
    written = true;
  }
  return verdict;
}

} // namespace Guard
