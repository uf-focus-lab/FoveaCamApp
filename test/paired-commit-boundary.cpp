// Actual GPIO bitbang + Dac applied-state publication. Simulate a pending
// strobe at IRQ restore immediately after both final APPLY falling edges.
#include "../firmware/include/Board.h"
#include "../firmware/include/MEMS.h"
#include "../firmware/include/Dac.h"
#include "fw-sim/sim.h"
#include <Arduino.h>
#include <cassert>
#include <cstring>
#include <iostream>

namespace {
using Packet::Command::MirrorPosition;
MirrorPosition oldLeft{{20000, 20000, 20000, 20000}}, oldRight = oldLeft;
MirrorPosition newLeft{{1000, 39000, 3000, 37000}},
    newRight{{5000, 35000, 7000, 33000}};
unsigned bits[2] = {};
uint32_t shifted[2] = {};
bool applied[2] = {};
unsigned boundaryChecks = 0, ordinaryChecks = 0, frames[2] = {};
bool same(const MirrorPosition &a, const MirrorPosition &b) {
  return std::memcmp(&a, &b, sizeof(a)) == 0;
}
void pendingStrobe() {
  MirrorPosition left, right;
  Dac::committed(left, right);
  if (applied[0] && applied[1]) {
    assert(same(left, newLeft) && same(right, newRight));
    // The first pending ISR runs before the subsequent SYNC-high edge.
    if (boundaryChecks == 0) {
      assert(Sim::pinLevel(Board::dac[0].cs.number) == LOW);
      assert(Sim::pinLevel(Board::dac[1].cs.number) == LOW);
    }
    ++boundaryChecks;
  } else {
    assert(same(left, oldLeft) && same(right, oldRight));
    ++ordinaryChecks;
  }
}
} // namespace
namespace Sim {
void onPinWrite(unsigned pin, uint8_t level) {
  for (unsigned lane = 0; lane < 2; ++lane) {
    const auto &bus = Board::dac[lane];
    if (pin == bus.cs.number && level == LOW) {
      bits[lane] = 0;
      shifted[lane] = 0;
    }
    if (pin == bus.sclk.number && level == LOW &&
        pinLevel(bus.cs.number) == LOW) {
      shifted[lane] = (shifted[lane] << 1) | pinLevel(bus.mosi.number);
      if (++bits[lane] == 24 && ((shifted[lane] >> 19) & 7) == 2)
        applied[lane] = true;
    }
  }
}
void onDacWord(uint8_t mask, const uint8_t *data, size_t size) {
  assert(size == 3);
  for (unsigned lane = 0; lane < 2; ++lane)
    if (mask & (1u << lane)) {
      const unsigned frame = frames[lane]++;
      assert(frame < 4);
      assert((data[0] & 7) == (frame == 2   ? 3
                               : frame == 3 ? 2
                                            : frame)); // A/B/D/C
      assert((data[0] >> 3) == (frame == 3 ? 2 : 0));
    }
}
} // namespace Sim
int main() {
  Global::log_level = Packet::Config::Log::OFF;
  Global::bias_voltage = 20000;
  Board::init();
  Dac::claim(Dac::Owner::PERIODIC);
  Sim::observeIrqRestore(pendingStrobe);
  Dac::drive(newLeft, newRight);
  Sim::observeIrqRestore(nullptr);
  assert(ordinaryChecks > 100 && boundaryChecks >= 2 && frames[0] == 4 &&
         frames[1] == 4);
  std::cout << "paired final-APPLY IRQ boundary publishes before pending "
               "strobe: OK\n";
}
