#pragma once

#include "UniformTrajectory.h"
#include <cstdint>

// Exact absolute scheduling math for a future qualified transport. Playback
// continues to use its existing loop cadence; these helpers do not arm timers.
namespace PeriodicDeadline {
using UniformTrajectory::Grid;
struct Point {
  uint64_t cycle = 0;
  uint16_t index = 0;
  uint64_t at = 0;
};
struct Window {
  bool hasDue = false;
  Point due;  // newest due slot; earlier slots are obsolete
  Point next; // first strictly future slot (phase zero when armed)
};
// Grid and indices come from validated trajectory metadata.
inline Point point(const Grid &g, uint64_t epoch, uint64_t cycle,
                   uint16_t index) {
  return {cycle, index, epoch + cycle * g.period + g.offset(index)};
}
inline Window window(const Grid &g, uint64_t epoch, uint64_t now) {
  Window out;
  if (now < epoch) {
    out.next = point(g, epoch, 0, 0);
    return out;
  }
  const uint64_t elapsed = now - epoch;
  const uint64_t cycle = elapsed / g.period;
  const uint32_t phase = elapsed % g.period;
  const uint16_t index = UniformTrajectory::indexAt(g, phase);
  out.hasDue = true;
  out.due = point(g, epoch, cycle, index);
  out.next = index + 1 == g.count ? point(g, epoch, cycle + 1, 0)
                                  : point(g, epoch, cycle, index + 1);
  return out;
}
// The number of obsolete slots between two sampled absolute points. A caller
// commits newest due once, never a catch-up burst; generation/epoch changes
// require clearing its prior point instead of carrying this count across runs.
inline uint64_t skipped(const Grid &g, const Point &previous,
                        const Point &due) {
  if (due.cycle < previous.cycle ||
      (due.cycle == previous.cycle && due.index <= previous.index))
    return 0;
  const uint64_t distance =
      (due.cycle - previous.cycle) * g.count + due.index - previous.index;
  return distance > 0 ? distance - 1 : 0;
}
} // namespace PeriodicDeadline
