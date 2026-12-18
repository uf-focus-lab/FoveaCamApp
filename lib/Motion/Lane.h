// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include "Calibration.h"
#include "Fit.h"
#include "Profile.h"
#include "Shape.h"
#include "Track.h"
#include <deque>
#include <vector>

namespace Motion {

// What one eye points at.
struct Target {
  enum class Kind : uint8_t { Code, Volts, Angle, Direction, Track };
  Kind kind = Kind::Code;
  Vec2 value;
  double distance_mm = PARALLEL;
  Motion::Track track;

  static Target code(Vec2 d) { return {Kind::Code, d}; }
  static Target volts(Vec2 v) { return {Kind::Volts, v}; }
  // This eye's own angle, bypassing stereo geometry.
  static Target angle(Vec2 rad) { return {Kind::Angle, rad}; }
  static Target direction(Vec2 rad, double distance_mm = PARALLEL) {
    return {Kind::Direction, rad, distance_mm};
  }
  static Target tracked(const Motion::Track &t) {
    Target out{Kind::Track};
    out.track = t;
    return out;
  }
};

// A target plus an optional periodic shape around it. Offsets do not apply
// to Code and Volts targets.
struct Reference {
  Target target;
  Shape shape;
  uint64_t phase_anchor_us = 0;
};

struct Tolerance {
  double exposed_d = 1.0;
  double blank_d = 3.0;
};

struct LaneConfig {
  Eye eye = Eye::L;
  EyeModel model;
  Geometry geometry;
  Limits limits = baselineLimits();
  Tolerance tolerance;
  FitOptions fit;
  // Calibrated transfer ramp; 0 keeps the uncalibrated profile.
  uint32_t ramp_us = 0;
  // Fractions of the caps a transfer may use. Fitting a cubic to a fast
  // acceleration ramp overshoots the endpoint acceleration.
  double slew_margin = 0.85;
  double accel_margin = 0.65;
  uint32_t max_transfer_us = 2'000'000;
};

struct Emitted {
  uint32_t seq;
  uint64_t t_us;
  Point16 p0;
  Join join;
  Segment segment;
};

// A SEGMENTS write: replaces from `first_seq`, starting at `t_start_us`.
struct Replacement {
  uint32_t first_seq = 0;
  uint64_t t_start_us = 0;
  Point16 p0;
  std::vector<Segment> segments;
};

// The continuous path of one eye. Time is passed in; nothing reads a clock.
class Lane {
public:
  explicit Lane(const LaneConfig &config);

  const LaneConfig &config() const { return config_; }
  const Tail &tail() const { return tail_; }
  const std::deque<Emitted> &history() const { return history_; }
  const std::vector<Window> &windows() const { return windows_; }

  // Start at rest on `held` with nothing queued.
  void reset(Point16 held, uint64_t t_us, uint32_t next_seq);

  // Rewind the emitted path to its first segment boundary at or after
  // now + lead; `at_us` receives the splice time.
  Fault splice(uint64_t now_us, uint32_t lead_us, uint64_t &at_us);

  // Replace the plan from `at_us` (not before the tail). An undrawable shape
  // is refused with Fault::Shape.
  Fault follow(const Reference &ref, uint64_t at_us);
  // Transfer from `leave_us` to land on `ref` exactly at `land_us`.
  Fault visit(const Reference &ref, uint64_t leave_us, uint64_t land_us);
  // Brake to rest.
  void hold(uint64_t at_us);
  // Apply a measurement to every piece following track `measured.id`,
  // deferring its position while an exposure window is open.
  void retrack(const Track &measured, uint64_t at_us);

  // Exposure windows in command time: exposed fitting tolerance and the
  // velocity-only track rule apply inside them.
  void expose(Window w);
  void unexpose(uint64_t from_us);

  // Shortest feasible transfer onto `ref` starting at `at_us`.
  uint32_t transferTo(const Reference &ref, uint64_t at_us);

  // Fit segments up to at least `until_us`. A segment the limits refuse
  // brakes the lane to rest and the first such fault is returned.
  Fault extend(uint64_t until_us);
  // Segments emitted since the last take, as one SEGMENTS write.
  Replacement take();
  // Forget history and plan that ended before `before_us`.
  void retire(uint64_t before_us);

  // Planned position in d.
  Vec2 at(double t_us);
  Vec2 rate(double t_us, double h = 1);
  Vec2 reference(const Reference &ref, double t_us) const;
  // End of the transfer of the plan piece active at `t_us`.
  uint64_t landing(double t_us);
  double tolerance(double t_us) const;
  Fault lastFault() const { return fault_; }

private:
  struct Piece {
    uint64_t begin_us;
    Reference ref;
    bool sized;
    uint32_t transfer_us;
    bool smooth = false;
    bool primed = false;
    bool pinned = false;
    Vec2 e0, ev0;
    Transfer progress;
  };

  size_t active(double t_us) const;
  void schedule(Piece p);
  void insert(Piece p);
  void prime(size_t i);
  void primeUntil(double t_us);
  void unprimeFrom(uint64_t t_us);
  Vec2 value(const Piece &p, double t_us) const;
  Vec2 decay(const Piece &p, double t_us) const;
  Vec2 referenceRate(const Reference &ref, double t_us) const;
  uint32_t transferTime(const Reference &ref, uint64_t begin, Vec2 x, Vec2 v,
                        bool smooth) const;
  void knots(uint64_t from, uint64_t until, std::vector<uint64_t> &out) const;
  void pin(Piece p);
  Vec2 stop(Vec2 x, Vec2 v, uint64_t at_us) const;

  LaneConfig config_;
  Tail tail_;
  std::vector<Piece> pieces_;
  std::vector<Window> windows_;
  std::deque<Emitted> history_;
  uint32_t unsent_ = 0;
  uint16_t hint_ = 0;
  Fault fault_ = Fault::None;
};

} // namespace Motion
