// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <cstdint>
#include <optional>

#include <Motion/Track.h>
#include <Motion/Types.h>

namespace Motion {

// How close a shifted sample comes to the edge: 0.04 px of the wide camera.
constexpr double SHIFT_RESOLUTION_RAD = 2e-5;

// Moves `measured` towards where `before` had it, no further than `takes` it
// needs: along both axes, else along one, and still where its own speed is too
// much. False when no such place is taken.
template <class Takes> bool inward(Track &measured, const Track &before, Takes takes) {
  const Vec2 back = before.at(double(measured.t_ref_us)) - measured.direction;
  for (const Vec2 velocity : {measured.velocity, Vec2{}})
    for (const Vec2 axes : {Vec2{1, 0}, Vec2{0, 1}, Vec2{1, 1}}) {
      Track in = measured, out = measured;
      in.velocity = out.velocity = velocity;
      in.direction = measured.direction + Vec2{axes.x * back.x, axes.y * back.y};
      if (!takes(in))
        continue;
      if (takes(out))
        in = out;
      while (peak(out.direction - in.direction) > SHIFT_RESOLUTION_RAD) {
        Track mid = out;
        mid.direction = (in.direction + out.direction) / 2.0;
        (takes(mid) ? in : out) = mid;
      }
      measured = in;
      return true;
    }
  return false;
}

enum class Placed : uint8_t { AsMeasured, Shifted, Held, Refused };

// A sample the lanes refuse for its range, though they reach where it is, is
// drawn where they still take it, or else held back for the one before.
template <class Reaches, class Before, class Takes>
Placed place(Track &measured, Fault fault, bool first, Reaches reaches, Before before, Takes takes) {
  if (fault == Fault::None)
    return Placed::AsMeasured;
  if (fault != Fault::Range || first || !reaches())
    return Placed::Refused;
  return inward(measured, before(), takes) ? Placed::Shifted : Placed::Held;
}

} // namespace Motion
