// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Dac::write on the bit-banged buses: a strobe pending at any interrupt
// restore sees the old pair until both final APPLY frames have shifted out,
// and the new pair (with its segment numbers) from then on.
#include <cstdio>
#include <cstdlib>

#include <Arduino.h>

#include "../firmware/include/Board.h"
#include "../firmware/include/Dac.h"
#include "../firmware/include/Global.h"
#include "fw-sim/sim.h"

#define CHECK(cond)                                                            \
  do {                                                                         \
    if (!(cond)) {                                                             \
      std::fprintf(stderr, "%s:%d: CHECK failed: %s\n", __FILE__, __LINE__,    \
                   #cond);                                                     \
      std::exit(1);                                                            \
    }                                                                          \
  } while (0)

namespace {

const Dac::Pair oldPair{{{100, -200}, {300, -400}}};
const Dac::Pair newPair{{{-20000, 15000}, {12000, -9000}}};
const uint32_t oldSeq[2] = {7, 9}, newSeq[2] = {8, 10};

unsigned bits[2] = {}, frames[2] = {};
uint32_t shifted[2] = {};
bool applied[2] = {};
unsigned boundaryChecks = 0, ordinaryChecks = 0;

bool holds(const Dac::Pair &pair, const uint32_t (&seq)[2]) {
  for (uint8_t lane = 0; lane < 2; lane++) {
    const auto w = Dac::written(lane);
    if (!(w.d == pair.lane[lane]) || w.seq != seq[lane]) return false;
  }
  return true;
}

// The strobe ISR itself restores interrupts on its way out.
bool inStrobe = false;

void pendingStrobe() {
  if (inStrobe) return;
  inStrobe = true;
  if (applied[0] && applied[1]) {
    CHECK(holds(newPair, newSeq));
    if (boundaryChecks == 0) {
      CHECK(Sim::pinLevel(Board::dac[0].cs.number) == LOW);
      CHECK(Sim::pinLevel(Board::dac[1].cs.number) == LOW);
    }
    ++boundaryChecks;
  } else {
    CHECK(holds(oldPair, oldSeq));
    ++ordinaryChecks;
  }
  inStrobe = false;
}

void pinWrite(unsigned pin, uint8_t level) {
  for (unsigned lane = 0; lane < 2; ++lane) {
    const auto &bus = Board::dac[lane];
    if (pin == bus.cs.number && level == LOW) bits[lane] = shifted[lane] = 0;
    if (pin == bus.sclk.number && level == LOW &&
        Sim::pinLevel(bus.cs.number) == LOW) {
      shifted[lane] = (shifted[lane] << 1) | Sim::pinLevel(bus.mosi.number);
      if (++bits[lane] == 24 && ((shifted[lane] >> 19) & 7) == 2)
        applied[lane] = true;
    }
  }
}

void dacWord(uint8_t mask, const uint8_t *data, size_t size) {
  CHECK(size == 3);
  for (unsigned lane = 0; lane < 2; ++lane)
    if (mask & (1u << lane)) {
      const unsigned frame = frames[lane]++;
      CHECK(frame < 4);
      CHECK((data[0] >> 3) == (frame == 3 ? 2 : 0)); // APPLY on the last
    }
}

} // namespace

int main() {
  Global::log_level = Packet::LogLevel::OFF;
  Board::init();
  Dac::write(oldPair, oldSeq);
  CHECK(holds(oldPair, oldSeq));
  Sim::onPinWrite = pinWrite;
  Sim::onDacWord = dacWord;
  Sim::onIrqRestore = pendingStrobe;
  Dac::write(newPair, newSeq);
  Sim::onIrqRestore = nullptr;
  CHECK(ordinaryChecks > 100 && boundaryChecks >= 2);
  CHECK(frames[0] == 4 && frames[1] == 4);
  CHECK(holds(newPair, newSeq));
  std::puts("paired final-APPLY boundary publishes before a pending strobe: OK");
}
