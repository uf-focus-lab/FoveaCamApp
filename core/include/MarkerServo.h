// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
#pragma once

// Turns one eye until a marker stands in the middle of its picture, or back to an
// origin while none is seen. Pure; not synchronized.
// spec: docs/spec/application/calibration.md#marker-servo

#include <algorithm>
#include <cmath>
#include <optional>

#include <Motion/Calibration.h>

#include "SteeringMap.h"

namespace Motion {

/** How far off its fit an eye points: a shift, and a turn of the picture (rad). */
struct PointingDrift {
  double x = 0, y = 0, roll = 0;
};

/** The fit's angle that looks at `observed`; the turn's error shrinks by `roll` a step. */
inline Vec2 withoutDrift(Vec2 observed, const PointingDrift &d) {
  Vec2 raw{observed.x - d.x, observed.y - d.y};
  if (d.roll != 0)
    for (int i = 0; i < 10; i++)
      raw = {std::atan(std::tan(observed.x) + d.roll * std::tan(raw.y)) - d.x,
             std::atan(std::tan(observed.y) - d.roll * std::tan(raw.x)) - d.y};
  return raw;
}

/** Where a fovea pixel looks, off the angle `from` of its eye; `h` is the
 *  fovea-to-wide homography there. Null at infinity. */
inline std::optional<Vec2> foveaPixelOffset(Vec2 from, const Homography &h, Vec2 center, Vec2 focal, double zoom,
                                            Vec2 pixel) {
  const auto project = [&](Vec2 p) -> std::optional<Vec2> {
    const double w = h[6] * p.x + h[7] * p.y + h[8];
    if (std::fabs(w) < 1e-9)
      return std::nullopt;
    return Vec2{(h[0] * p.x + h[1] * p.y + h[2]) / w, (h[3] * p.x + h[4] * p.y + h[5]) / w};
  };
  const auto at = project(pixel), neutral = project(center);
  if (!at || !neutral)
    return std::nullopt;
  return Vec2{std::atan(std::tan(from.x) + (at->x - neutral->x) / (focal.x * zoom)) - from.x,
              std::atan(std::tan(from.y) + (at->y - neutral->y) / (focal.y * zoom)) - from.y};
}

class MarkerServo {
public:
  /** Misses in a row after which the marker counts as gone. */
  static constexpr int GONE_AFTER = 5;

  double kp = 0;
  bool angles = false;
  std::optional<Vec2> hold; // the operator's pin

  /** The next setpoint goes on from `at`. */
  void startAt(Vec2 at) { at_ = at; }
  Vec2 at() const { return at_; }
  /** The last setpoint stopped at the range. */
  bool limited() const { return limited_; }

  /** One detection's setpoint; null to hold. `error`: the marker's offset, null
   *  when it is not seen. `range`: volts a volts setpoint stops at, 0 for none. */
  std::optional<Vec2> step(std::optional<Vec2> error, Vec2 origin, double range) {
    misses_ = error ? 0 : misses_ + 1;
    Vec2 next = at_;
    if (hold)
      next = *hold;
    else if (error)
      next = {at_.x + kp * error->x, at_.y + kp * error->y};
    else if (misses_ < GONE_AFTER)
      return std::nullopt;
    else
      next = {at_.x + back(at_.x - origin.x), at_.y + back(at_.y - origin.y)};
    if (!std::isfinite(next.x) || !std::isfinite(next.y))
      return std::nullopt;
    const Vec2 wanted = next;
    if (!angles && range > 0)
      next = {std::clamp(next.x, -range, range), std::clamp(next.y, -range, range)};
    limited_ = next.x != wanted.x || next.y != wanted.y;
    return at_ = next;
  }

private:
  // Volts go back by at most `kp` a step, angles by its part of what is left.
  double back(double off) const { return angles ? -kp * off : -std::copysign(std::min(std::fabs(off), kp), off); }

  Vec2 at_;
  int misses_ = 0;
  bool limited_ = false;
};

} // namespace Motion
