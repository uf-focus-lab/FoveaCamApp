// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, zhangyuxuan@ufl.edu
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <cstdint>

#include <Protocol/Packet.h>

// Paired writes of both mirror DACs. Only Guard::admit calls write().
namespace Dac {

// Differential offset `d` of each axis from the bias.
struct Point {
  int16_t x = 0, y = 0;
};
inline bool operator==(const Point &a, const Point &b) {
  return a.x == b.x && a.y == b.y;
}

struct Pair {
  Point lane[Packet::LANES];
};

// What a lane's DAC holds and the segment that produced it.
struct Written {
  Point d;
  uint32_t seq;
};

// Writes both mirrors in one paired update, electrodes at bias ± d. The new
// values become visible to written() on the shared final APPLY edge, before
// any strobe interrupt can observe the bus.
void write(const Pair &d, const uint32_t (&seq)[Packet::LANES]);
Written written(uint8_t lane);
// The DACs sit at the bias (d = 0) after a MEMS enable or park.
void reset();

} // namespace Dac
