#pragma once

#include <Protocol/Packet.h>
#include <cstdint>

// Pure compact-table math shared by playback, deterministic tests and the
// Cortex-M7 benchmark. All phases are absolute-clock microseconds modulo P.
namespace UniformTrajectory {
using Packet::Command::MirrorPosition;
struct Grid {
  uint32_t period;
  uint16_t count;
  uint32_t whole, remainder;
  Grid(uint32_t p, uint16_t n)
      : period(p), count(n), whole(p / n), remainder(p % n) {}
  // round(i*P/N), half-up, without a wide division. offset(N) == P.
  uint32_t offset(uint16_t i) const {
    return uint32_t(i) * whole + (uint32_t(i) * remainder + count / 2) / count;
  }
};
struct Segment {
  uint16_t a, b;
  uint64_t fraction; // Q32; one shared fraction for every DAC channel
};
inline uint16_t indexAt(const Grid &g, uint32_t phase) {
  uint16_t a = uint64_t(phase) * g.count / g.period;
  if (a + 1 < g.count && g.offset(a + 1) <= phase)
    ++a;
  return a;
}
inline Segment segment(const Grid &g, uint32_t phase) {
  const uint16_t a = indexAt(g, phase);
  const uint16_t b = a + 1 == g.count ? 0 : a + 1;
  const uint32_t start = g.offset(a);
  const uint32_t span = (b ? g.offset(b) : g.period) - start;
  return {a, b, ((uint64_t(phase - start) << 32) + span / 2) / span};
}
inline MirrorPosition interpolate(const MirrorPosition &a,
                                  const MirrorPosition &b, uint64_t fraction) {
  MirrorPosition value;
  for (uint8_t c = 0; c < 4; ++c) {
    const int32_t delta = int32_t(b.ch[c]) - a.ch[c];
    const uint64_t magnitude = uint64_t(delta < 0 ? -delta : delta) * fraction;
    const int32_t step = (magnitude + (uint64_t(1) << 31)) >> 32;
    value.ch[c] = int32_t(a.ch[c]) + (delta < 0 ? -step : step);
  }
  return value;
}
} // namespace UniformTrajectory
