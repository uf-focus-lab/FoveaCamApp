// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, zhangyuxuan@ufl.edu
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include <Arduino.h>

#include "Dac.h"
#include "Global.h"
#include "Irq.h"
#include "MEMS.h"

namespace Dac {

namespace {

volatile Written published[Packet::LANES]{};

struct Applied {
  const Pair &d;
  const uint32_t (&seq)[Packet::LANES];
};

// Runs inside the final APPLY-edge critical section: bounded RAM stores only.
void publish(void *context) {
  const auto &applied = *static_cast<const Applied *>(context);
  for (unsigned lane = 0; lane < Packet::LANES; lane++) {
    published[lane].d.x = applied.d.lane[lane].x;
    published[lane].d.y = applied.d.lane[lane].y;
    published[lane].seq = applied.seq[lane];
  }
}

} // namespace

void write(const Pair &d, const uint32_t (&seq)[Packet::LANES]) {
  MEMS::set(MEMS::Device::LEFT,
            MEMS::channels(Global::bias, d.lane[0].x, d.lane[0].y));
  MEMS::set(MEMS::Device::RIGHT,
            MEMS::channels(Global::bias, d.lane[1].x, d.lane[1].y));
  Applied applied{d, seq};
  MEMS::apply(publish, &applied);
}

Written written(uint8_t lane) {
  Irq::Guard masked;
  Written out;
  out.d.x = published[lane].d.x;
  out.d.y = published[lane].d.y;
  out.seq = published[lane].seq;
  return out;
}

void reset() {
  Irq::Guard masked;
  for (auto &lane : published) {
    lane.d.x = 0;
    lane.d.y = 0;
  }
}

} // namespace Dac
