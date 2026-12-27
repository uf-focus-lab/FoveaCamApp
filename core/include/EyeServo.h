// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
#pragma once

// One eye's visual servo: turns the eye so that a tracked point stays at a goal in
// the eye's own picture. Pure; not synchronized.
// spec: docs/spec/application/split-tracking.md#visual-servo

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <optional>

#include <Motion/Calibration.h>

namespace Motion {

struct Gains {
  double kp = 0, ki = 0, kd = 0;
  bool operator==(const Gains &) const = default;
};

class EyeServo {
public:
  /** Misses in a row that end a run. */
  static constexpr int LOST_AFTER = 10;

  struct Params {
    Gains gains;
    Vec2 goal;                     // px
    std::optional<Vec2> radPerPx;  // unset: the servo holds
    double maxStepRad = 0.005;     // per result
  };
  Params params;

  /** Starts over, from `angle` when given, else from the last aim. */
  void start(std::optional<Vec2> angle) {
    forget();
    misses_ = 0;
    running_ = true;
    if (angle)
      aim_ = *angle;
  }
  void stop() { running_ = false; }
  /** Continues from where the mirror is: an aim it could not take must not wind up. */
  void restartAt(Vec2 angle) {
    forget();
    aim_ = angle;
  }

  bool running() const { return running_; }
  Vec2 aim() const { return aim_; }

  /** True when this miss ends the run. */
  bool miss() {
    if (!running_ || ++misses_ < LOST_AFTER)
      return false;
    running_ = false;
    return true;
  }
  void seen() { misses_ = 0; }

  /** What the picture says the eye should turn by. */
  std::optional<Vec2> correction(Vec2 point) const {
    if (!params.radPerPx)
      return std::nullopt;
    return Vec2{(point.x - params.goal.x) * params.radPerPx->x, (point.y - params.goal.y) * params.radPerPx->y};
  }

  /** The next aim. The correction, added to where the mirror pointed when the frame
   *  was exposed, is the target's direction; the aim moves toward it. A frame
   *  exposed before an earlier aim landed measures the same direction, so it never
   *  adds that aim's correction again. */
  Vec2 step(Vec2 mirrorAtExposure, Vec2 correction, int64_t frameNs) {
    const double dt = lastNs_ ? double(frameNs - lastNs_) / 1e9 : 0;
    lastNs_ = frameNs;
    aim_.x += x_.step(mirrorAtExposure.x + correction.x - aim_.x, dt, params);
    aim_.y += y_.step(mirrorAtExposure.y + correction.y - aim_.y, dt, params);
    return aim_;
  }

private:
  struct Axis {
    double integral = 0, last = 0;

    // The integral grows only while the step is not clamped, or to unwind it.
    double step(double error, double dt, const Params &p) {
      const double limit = std::abs(p.maxStepRad);
      const auto clamped = [&](double v) { return std::clamp(v, -limit, limit); };
      if (!(dt > 0))
        return clamped(p.gains.kp * error);
      const double grown = integral + error * dt;
      const double wanted = p.gains.kp * error + p.gains.ki * grown + p.gains.kd * (error - last) / dt;
      if (clamped(wanted) == wanted || std::signbit(error) != std::signbit(wanted))
        integral = grown;
      last = error;
      return clamped(wanted);
    }
  };

  /** The next step is proportional only. */
  void forget() {
    x_ = y_ = {};
    lastNs_ = 0;
  }

  Axis x_, y_;
  Vec2 aim_;
  int misses_ = 0;
  int64_t lastNs_ = 0;
  bool running_ = false;
};

} // namespace Motion
