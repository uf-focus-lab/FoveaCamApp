// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include "Calibration.h"
#include "Fit.h"
#include "Mirror.h"
#include "Profile.h"
#include "Shape.h"
#include "Track.h"
#include <array>
#include <deque>
#include <map>
#include <memory>
#include <optional>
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
  // The frame a shape is checked in: a track's, held where it was sampled.
  Target framed() const {
    return kind == Kind::Track ? direction(track.direction, track.distance_mm) : *this;
  }
};

// A target plus an optional periodic shape around it, its offsets in the
// target's own units: volts around a Volts target, radians around the
// others. Offsets do not apply to Code targets.
struct Reference {
  Target target;
  Shape shape;
  uint64_t phase_anchor_us = 0;
  // `t_us` within the shape's period, counted from the phase anchor.
  double local(double t_us) const;
};

struct Tolerance {
  double exposed_d = 1.0;
  double blank_d = 3.0;
  // The judged mirror of a held window on an ideal lane.
  double held_d = 0.5;
  // The mirror within this of a row's line: the row's sweep. The modelled
  // mirror keeps the exposed tolerance clear for the fitted command.
  double sweep_d = 2.0;
  // The same for a repeating scan, whose turns may leave as much ringing:
  // half a fovea pixel, below the mirror's jitter at rest.
  double scan_d = 3.0;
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
  // Fractions of the caps the decay of a transfer may use by itself.
  // Fitting a cubic to a fast acceleration ramp overshoots the endpoint
  // acceleration.
  double slew_margin = 0.95;
  double accel_margin = 0.9;
  // Fraction of the caps a minimum-time turn uses beyond the rounding of
  // its own segments: the fitted cubic of a calibrated turn differs from it
  // by the steering map's curvature.
  double turn_margin = 0.99;
  uint32_t max_transfer_us = 2'000'000;
  // Raster turns may leave this much more ringing, 1/quality (quality no
  // lower than 0.1), and settle that much less: 1 turns cleanly, lower ones
  // turn sooner.
  double quality = 1;
  // How many times the ringing a turn may leave, and how early it may settle:
  // fastest() raises it until the turns fit the time they are given.
  double loosening = 1;
  // A repeating scan searches its turns finer (a second-order shaper tuned
  // across the record's spread, the ramps that ring least, quieter longer
  // arcs, the shortest settling), lets them ring to `tolerance.scan_d`
  // and judges its sweeps against the modelled mirror; a tour's lanes keep
  // the coarser search their replans afford.
  bool scan_turns = true;
  // Most segments one lap of a scan may take to be repeated; 0 repeats none.
  uint32_t lap_segments = 0;
  // Dynamics from the command to the mirror per d axis; the gain is left to
  // the steering map. With ideal plants the command is the intended mirror
  // path. Otherwise the command is the plant inverse of that path: pieces,
  // landings and windows are in mirror time, transfers and raster turns are
  // blends smooth enough to invert, the fitting tolerance is the exposed one
  // throughout, and no segment spans more than two thirds of a resonance
  // period.
  Mirror::Plant plant[2];
  // The range of each modelled plant's resonance and Q: a sweep holds
  // within its tolerance across it.
  Mirror::Spread spread[2];
  // The plant an ideal lane's mirror is judged by: a held visit's window
  // opens once this plant, driven by the command, holds the target within
  // the exposed tolerance, and its mirror trails the command by this plant's
  // lag. Ideal: the mirror is the command.
  Mirror::Plant nominal[2];
  // Shortest blend, in periods of the slowest modelled resonance. Longer
  // blends leave less resonance energy when the plant differs from the
  // model.
  double blend_periods = 0;
  // The brake the controller starts on an underrun or a halt from a command
  // moving at v, d/µs: shaped, it runs on at v for `run_us[axis]`; capped,
  // it decelerates at `decel_d_per_us2`; either clamped to `clamp_d`. Below
  // that clamp, no accepted command brakes to rest outside the range.
  struct Brake {
    bool shaped = false;
    double run_us[2] = {0, 0};
    double decel_d_per_us2 = 0;
    double clamp_d = 0;
  } brake;

  // How far a command turning back at the acceleration cap runs on within one
  // shortest segment, d.
  double turnRoom() const { return limits.accel() * fit.min_us * fit.min_us / 8; }
  // The farthest command, on either axis, that a blend still comes to rest at:
  // the range less the room to turn back from it and the fitting tolerance. A
  // target past it, up to the range, is only reached by the longest transfer.
  double edge() const { return limits.range_d - turnRoom() - tolerance.exposed_d; }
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
  // The segments from `fresh` on each repeat the one `back` before it.
  size_t fresh = SIZE_MAX;
  uint32_t back = 0;
};

// A bounded cache: put() empties it before a new key once it holds more
// than `cap` entries.
template <class K, class V> class Memo {
public:
  const V *find(const K &k) const {
    const auto it = map_.find(k);
    return it == map_.end() ? nullptr : &it->second;
  }
  V &put(const K &k, size_t cap) {
    if (map_.size() > cap && !map_.count(k))
      map_.clear();
    return map_[k];
  }
  void merge(const Memo &other) { map_.insert(other.map_.begin(), other.map_.end()); }
  template <class F> void forEach(F &&f) {
    for (auto &entry : map_)
      f(entry.second);
  }

private:
  std::map<K, V> map_;
};

// The continuous path of one eye. Time is passed in; nothing reads a clock.
class Lane {
public:
  explicit Lane(const LaneConfig &config);

  const LaneConfig &config() const { return config_; }
  void setQuality(double quality);
  void setScanTurns(bool scan);
  // The plants a commanded turn's ringing is judged at, per axis.
  std::vector<std::array<Mirror::Plant, 2>> corners() const;
  const Tail &tail() const { return tail_; }
  const std::deque<Emitted> &history() const { return history_; }
  const std::vector<Window> &windows() const { return windows_; }

  // Start at rest on `held` with nothing queued.
  void reset(Point16 held, uint64_t t_us, uint32_t next_seq);

  // Rewind the emitted path to its first segment boundary at or after
  // now + lead; `at_us` receives the splice time.
  Fault splice(uint64_t now_us, uint32_t lead_us, uint64_t &at_us);

  // Replace the plan from `at_us` (not before the tail). Fault::Shape for a
  // malformed shape, Fault::Range for one leaving the range, Fault::Slew
  // where an ideal lane never catches up with it.
  Fault follow(const Reference &ref, uint64_t at_us);
  // Transfer from `leave_us` to land on `ref` at `land_us`, or on a raster
  // at the first row start from then.
  Fault visit(const Reference &ref, uint64_t leave_us, uint64_t land_us);
  // Brake to rest.
  void hold(uint64_t at_us);
  // Apply a measurement to every piece following track `measured.id`, from
  // the first visit that still lands on it: the one the lane is on its way to
  // only when it lands as planned, never one whose window is open. Returns
  // when it applies from; none where nothing following the track is left to
  // move.
  std::optional<uint64_t> retrack(const Track &measured, uint64_t at_us);

  // Exposure windows in command time: the exposed fitting tolerance applies
  // inside them, and a track sample goes behind them.
  void expose(Window w);
  void unexpose(uint64_t from_us);
  // Drop the pieces planned to begin after `after_us`, which is planned
  // again from there.
  void unplan(uint64_t after_us);

  // Shortest feasible transfer onto `ref` starting at `at_us`, ending at a
  // row start for a raster unless `row` is false. On a modelled lane on a
  // line at `at_us`, a transfer onto the start of a raster's first row is a
  // commanded turn where one fits.
  uint32_t transferTo(const Reference &ref, uint64_t at_us, bool row = true);
  // transferTo(), or none (0) when no transfer is shorter than `below_us`.
  uint32_t transferBelow(const Reference &ref, uint64_t at_us, uint32_t below_us);
  // Whether a visit leaving at `at_us` lands on `ref` in exactly
  // `transfer_us`, as blendFits() judges it.
  bool transferFits(const Reference &ref, uint64_t at_us, uint32_t transfer_us);
  // First time from `at_us` the lane is on a line a commanded transfer can
  // leave from: landed, and inside a raster's row.
  uint64_t onLine(uint64_t at_us);
  // First time from `at_us` a modelled lane is in no run-up onto a row and
  // no blend onto a point: a blend leaving either midway compounds its
  // curvature past the caps and the fitted cubics' snap, so the lane lands
  // it first. Nor does it leave a raster in a turn or within four shortest
  // segments of a row's end, between the turn's corners: it leaves at the
  // next row's start. Other transfers are left where they are.
  uint64_t landed(uint64_t at_us);
  // The reference the lane follows at `at_us`.
  const Reference &following(uint64_t at_us);
  // Give `ref` the closest shape this lane's limits draw in the time asked
  // for. With `period_us`, a raster gets minimum-time turns around its target
  // at the phase anchor; a nonzero one keeps that period and lengthens the
  // rows, within the raster's pitch where it has one.
  // Turns that do not fit ring more, as little more as fits; where turns at
  // the caps do not fit either, or a ring is too fast for them, the shape
  // shrinks about its centre. Fault::Range when `ref` itself leaves the
  // range.
  Fault closest(Reference &ref, std::optional<uint32_t> period_us = {}) const;

  // Fit segments up to at least `until_us`. Where the caps cannot follow the
  // plan the command flies as near to it as they allow (departure()). A
  // plan leaving the range brakes the lane to rest: Fault::Range.
  Fault extend(uint64_t until_us);
  // Segments emitted since the last take, as one SEGMENTS write.
  Replacement take();
  // Forget history and plan that ended before `before_us`.
  void retire(uint64_t before_us);

  // A scan on a still target is drawn over one whole period once the lane has
  // landed on it; from then on extend() repeats that lap, segment by segment,
  // until something else is planned. Its segments; 0 while none repeats.
  uint32_t lapSegments() const;
  // The most segments a lap may take to be repeated from now on: a lap that
  // repeats when none may is ended where it closes.
  void repeatLaps(uint32_t most);
  // The scan takes more segments a period than may be repeated.
  bool lapTooLong() const { return pieces_.back().lap && pieces_.back().lap->too_long; }

  // True when a plant is not ideal.
  bool modelled() const { return model_; }
  // First mirror time from which the plan can still change.
  uint64_t earliest() const { return tail_.t_us + lead_us_; }
  // How far the mirror trails the command on a constant-velocity path, µs,
  // per d axis; on an ideal lane, the nominal plant's.
  Vec2 lag() const;
  // An ideal lane whose windows are judged by a nominal plant.
  bool judged() const { return !model_ && judged_; }
  // Where the modelled mirror holds each row's line within the sweep
  // tolerance, in mirror time from the period start: on a modelled lane,
  // across the plant's spread; on a judged one, under the nominal plant,
  // whose command leads by `lead_us`. The first row's may begin before the period. A
  // ring is one sweep, where the mirror holds the ring itself: the whole
  // period when it does throughout. The tolerance is the configured one,
  // raised until every sweep lasts `least_us` (0: half its row, a ring's
  // whole period); a nonzero
  // `tolerance_d` replaces it. The fault of a lane drawing `ref` from rest
  // when it cannot.
  struct Residual {
    // The tolerance the sweeps hold, and the mirror's largest predicted
    // departure from the rows' lines inside them.
    double tolerance_d = 0, error_d = 0, error_rad = 0;
    // The command's peaks over the period, as parts of the lane's limits.
    struct Use {
      double accel = 0, slew = 0, range = 0;
    } use;
  };
  Fault sweeps(const Reference &ref, std::vector<Shape::Sweep> &out, uint32_t lead_us = 0,
               double tolerance_d = 0, uint32_t least_us = 0, Residual *residual = nullptr) const;
  // Of what is planned between two command times.
  Residual::Use use(double from_us, double to_us) const;
  // Fault::None when one period of `ref` keeps the command within the caps
  // and its target, a track where measured, within the range, and a brake
  // from the command, carrying a track's own rate too, rests inside it.
  Fault drawable(const Reference &ref) const;
  // Whether `ref` takes the command, or a brake from it, out of the range:
  // the one thing a lane does not fly.
  // A still target past the edge is flown at the edge; the result says how far
  // short, d per axis: zero for a target inside, on a track or not finite, all
  // left as they are.
  Vec2 toEdge(Target &target) const;
  bool leavesRange(const Reference &ref) const { return drawable(ref) == Fault::Range; }
private:
  // `drift`: the rate, d/µs, a track adds to the shape drawn in its frame.
  Fault drawableNow(const Reference &ref, Vec2 drift = {}) const;

public:
  // Shortens the track's coast to brake within the range with `shape`
  // drawn around it; Range when the measured position, its brake alone or
  // the shape where it is sampled leaves it.
  Fault coast(Track &track, const Shape &shape = {}) const;
  // Intended mirror position at mirror time `t_us`.
  Vec2 mirror(double t_us);
  // Command position, rate and acceleration at command time `t_us`.
  void command(double t_us, Vec2 (&c)[3]);

  // Planned command position in d.
  Vec2 at(double t_us);
  Vec2 rate(double t_us, double h = 1);
  Vec2 reference(const Reference &ref, double t_us) const;
  // End of the transfer of the plan piece active at `t_us`.
  uint64_t landing(double t_us);
  double tolerance(double t_us) const;
  // The lightly damped mode of an axis' modelled mirror, rad/µs; 0 without
  // one.
  std::complex<double> mode(int axis) const;
  Fault lastFault() const { return fault_; }
  // The farthest the command has left the plan where the caps could not
  // follow it, d.
  double departure() const { return departure_; }
  // Transfers onto a track that landed later than planned.
  uint64_t relands() const { return relands_; }
  // Times a shape on a track too fast for the lane drew on a slower frame.
  uint64_t slows() const { return slows_; }
  // Visits a track sample went behind because they could not have landed.
  uint64_t holds() const { return holds_; }
  // Gives this copy its own caches, so it can plan on another thread.
  void isolate();
  // Takes what an isolated copy, done planning, found and this lane lacks.
  void adopt(const Lane &copy);

private:
  // A transfer flown as a commanded turn from the line the lane leaves on,
  // `from` and `rate` at the transfer's start, to the start of a raster's
  // first row at its end; `onto` the command line per axis the turn ends on.
  // With a `run_up`, the turn ends at rest where the run-up onto the row
  // starts, and the run-up follows it. `duration_us`: the shortest transfer.
  struct Swung {
    Swing swing;
    Turn turn;
    Vec2 from, rate;
    Swing::Line onto[2];
    double run_up = 0;
    uint32_t duration_us = 0;
  };
  // The command lines a commanded transfer leaves from, per axis.
  void fromLines(const Swung &s, Swing::Line (&out)[2]) const;
  struct Piece {
    uint64_t begin_us;
    Reference ref;
    bool sized;
    uint32_t transfer_us;
    bool smooth = false;
    bool primed = false;
    bool pinned = false;
    // The transfer blends from the previous piece instead of decaying.
    bool blend = false;
    // A rescue put it there: it lands or slows the sample before it, so it
    // is never held back.
    bool rescue = false;
    std::shared_ptr<const Swung> swung;
    Vec2 e0, ev0;
    Transfer progress;
    // A lap of the piece's shape as fitted: `segments` from `seq` on, which
    // starts at `from_us`. Closed, it is one period and each lap after repeats
    // it.
    struct Lap {
      uint32_t seq;
      uint64_t from_us;
      Point16 p0;
      std::vector<Segment> segments;
      bool closed = false, too_long = false;
    };
    std::optional<Lap> lap;

    // Held at `pose` from `at`, fixed in the plan.
    static Piece standing(uint64_t at, Vec2 pose) {
      Piece p{at, {Target::code(pose)}, true, 0};
      p.primed = p.pinned = true;
      return p;
    }
    // Braking smoothly to rest at `pose` from `at`.
    static Piece stopping(uint64_t at, Vec2 pose) {
      Piece p{at, {Target::code(pose)}, false, 0};
      p.smooth = true;
      return p;
    }
    // Onto `ref` from `at` in the shortest transfer the lane finds.
    static Piece onto(uint64_t at, const Reference &ref) { return {at, ref, false, 0}; }
    // Onto `ref` from `at`, landing `transfer_us` later.
    static Piece landing(uint64_t at, const Reference &ref, uint32_t transfer_us) {
      return {at, ref, true, transfer_us};
    }
  };

  size_t active(double t_us) const;
  // `at_us`, or the close of the window open then or that the visit active
  // then has left for.
  uint64_t behindWindow(uint64_t at_us) const;
  // Whether the visit the lane is on its way to at `at_us` takes `measured` up
  // and still lands when it was to.
  bool relanded(const Track &measured, uint64_t at_us);
  // The window close of the first visit leaving from `from_us` on that lands
  // too late. One that lands later than planned takes the whole gap before its
  // window; one on `track`, a jump too far for that gap, as much of the window
  // as it needs.
  std::optional<uint64_t> missedVisit(uint64_t from_us, uint32_t track);
  // `at_us`, no earlier than the plan can change, with the plan primed to it.
  uint64_t primedFrom(uint64_t at_us);
  // A fit that cannot go on from the tail fits the last segment not yet
  // taken again in segments half as long, so the tail follows the path
  // closer; false when there is none that long.
  bool refitting();
  // The next draw's first segment, as its fit would choose it, joins and
  // turns from the tail.
  bool leaves();
  // A sample that begins too soon after a tail already sent to join from
  // it begins two shortest segments after the tail, so the segment before
  // it can still be fitted again.
  bool deferring(uint64_t at);
  // Lands the transfer onto a track active at `at` again from `at`, as
  // soon as it fits; false when it is not such a transfer.
  bool relanding(uint64_t at);
  // A shape on a track the lane cannot follow from `at` lags it: its frame
  // moves at half the track's speed from there, down to still.
  bool slowing(uint64_t at);
  // A track sample the lane cannot take up from `at`, where nothing of it
  // is drawn yet, is held back: the lane keeps the sample before it.
  bool holding(uint64_t at);
  // The piece a piece scheduled at `t_us` follows: one beginning there is
  // replaced.
  size_t preceding(double t_us) const;
  // The state a transfer begun at `at` leaves piece `prev` from: the
  // emitted tail when it is there, else the planned path.
  void leaving(size_t prev, uint64_t at, Vec2 &x, Vec2 &v) const;
  // The command holding `target` at `t_us`.
  Vec2 commanded(const Target &target, double t_us) const;
  bool reachable(const Target &target, double t_us, double margin_d = 0) const;
  // How far, per axis, the command of `shape` drawn around the track's
  // position at `t_us`, and a brake from it, reach from the command there.
  Vec2 reach(const Track &track, const Shape &shape, double t_us) const;
  Fault reachable(const Reference &ref) const;
  // Whether the poses of `ref`, its gaps' aside, lie within the range.
  bool shapeReachable(const Reference &ref) const;
  void schedule(Piece p);
  void insert(Piece p);
  void prime(size_t i);
  void primeUntil(double t_us);
  void unprimeFrom(uint64_t t_us);
  Vec2 value(size_t i, double t_us) const;
  Vec2 decayed(const Piece &p, double t_us) const;
  Series2 series(size_t i, double t_us) const;
  Series2 referenceSeries(const Reference &ref, double t_us) const;
  Series2 approachSeries(const Reference &ref, double t_us, double land_us) const;
  // What every time of an approach onto a raster landing at `land_us` shares:
  // the landing row's series there and the run-up.
  struct Landing {
    Series2 at;
    double run_up = 1;
  };
  Landing landingOn(const Reference &ref, double land_us) const;
  Series2 approachSeries(const Reference &ref, double t_us, double land_us,
                         const Landing &landing) const;
  // Whether the path onto `ref` at `t_us` is the run-up of a landing at
  // `land_us` rather than the reference itself.
  static bool approaching(const Reference &ref, double t_us, double land_us);
  Series2 pointSeries(const Target &target, const Series2 &offset, double t_us) const;
  // Command and its first four derivatives for the mirror path `y` on
  // `axis`; commandOf() on both.
  void inverse(const Series2 &y, int axis, Vec2 (&c)[5]) const;
  void commandOf(const Series2 &y, Vec2 (&c)[5]) const;
  // Acceleration bound of the quantised cubics fitted to the command,
  // from its acceleration and fourth derivative `c`.
  double fittedAccel(const Vec2 (&c)[5]) const;
  // Where a fitted command at `p` moving at `v` comes to rest turning back
  // as soon as a new target asks: one join step, then the acceleration cap,
  // and the bulge of the shortest segment's control points over that turn.
  Vec2 turnRest(Vec2 p, Vec2 v) const;
  // Largest fourth derivative of the command a cubic of the shortest
  // segment follows within the tolerance left after rounding.
  double fitSnap() const;
  // Whether a blend of `transfer_us` from piece `prev` lands on `ref`: within
  // the margins, or, where it lasts long already, a little over what the paths
  // it joins use. A shape drawn at the caps leaves a blend across it no margin
  // at any length; the fitted segments keep the caps and fly such a blend as
  // near as they allow.
  bool blendFits(const Reference &ref, uint64_t begin_us, size_t prev, uint32_t transfer_us) const;
  bool blendKeeps(const Reference &ref, uint64_t begin_us, size_t prev, uint32_t transfer_us,
                  bool loose) const;
  uint32_t blendTime(const Reference &ref, uint64_t begin_us, size_t prev,
                     uint32_t longest = UINT32_MAX) const;
  bool decayFits(const Reference &ref, uint64_t begin_us, Vec2 x, Vec2 v, bool smooth,
                 uint32_t transfer_us, bool alone) const;
  template <class Fits>
  uint32_t shortest(uint32_t first, const Fits &fits, uint32_t longest = UINT32_MAX) const;
  Vec2 stopBlend(size_t prev, uint64_t at_us) const;
  // `p` within the range, a stop's room inside its edge, or no farther out
  // than `from`.
  Vec2 inRange(Vec2 p, Vec2 from) const;
  double stopRoom() const { return 0.02 * config_.limits.range_d; }
  // Where the controller's brake from command `p` moving at `v` rests; `p`
  // where the controller clamps it to the range itself.
  Vec2 brakeRest(Vec2 p, Vec2 v) const;
  // How long a modelled lane's approach to a raster landing at `land` eases
  // from rest onto its first row: two periods of the slowest modelled
  // resonance or the lane's shortest blend, longer for a row too fast to ease
  // within a quarter of the acceleration cap, and longer still until the
  // fitted cubics follow its inverted command within the caps.
  double runUp(const Reference &r, double land) const;
  // The shortest run-up from `us` at `rate`, d/µs, whose inverted command
  // the fitted cubics follow within the caps.
  double followedRunUp(Vec2 rate, double us) const;
  // Whether the command along `segments` from `p0` stays within the range,
  // or no farther out than `p0`, and a brake from anywhere on it rests
  // within it, or no farther out than where the brake starts.
  bool brakesWithin(Point16 p0, const std::vector<Segment> &segments) const;
  // Raster gaps as blends of their own durations; false for a zero gap.
  bool smoothGaps(Shape &shape) const;
  // Least headroom of the command over the gap after `row`: 1 unused,
  // negative over a margin.
  double gapRoom(const Reference &ref, const Raster &r, unsigned row) const;
  // Give `r` the smoothed turn of `duration` with the most headroom, for
  // the row gaps or the back gap; false when none fits.
  bool turnFor(const Reference &ref, Raster &r, bool back, uint32_t duration) const;
  // The turns of closest(), at this lane's loosening and `ref`'s size: false
  // when they do not fit.
  bool turned(Reference &ref, uint32_t period_us) const;
  // Fastest turns on a modelled lane: blends of the mirror path, or
  // commanded turns when `swung`.
  bool fastestBlend(Reference &ref, uint32_t period_us, bool swung) const;
  // The commanded turn of a gap after `row` with the fewest microseconds
  // whose ringing stays within the tolerance at every plant the record
  // allows; `floor_us` the shortest gap. False when none fits.
  // `settled` carries each shaper order's settling to the next call as its first guess.
  bool swingFor(const Reference &ref, Raster &r, bool back, uint32_t floor_us,
                std::map<int, uint32_t> *settled = nullptr) const;
  // The commanded turn between every pair of `ends` with the fewest
  // microseconds, at least `floor_us`; false when none fits. A `transfer`
  // keeps to the transfer margins rather than the turn margin; with
  // `shapedAccel` the acceleration cap holds for the shaped command. A
  // nonzero `row_us` repeats the turn after every such row.
  // On entry a commanded `turn` is a turn found for a shorter gap: a scan
  // keeps it, coasting longer, where it still fits.
  bool swingOf(const std::vector<Swing::Ends> &ends, uint32_t floor_us,
               std::map<int, uint32_t> *settled, Turn &turn, bool transfer = false,
               bool shapedAccel = false, double row_us = 0) const;
  // The commanded transfer from the line the lane is on at `begin_us` onto
  // the first row of raster `ref`, `gap_us` long (0: the shortest); null
  // when the lane is on no line there or no turn fits.
  std::shared_ptr<const Swung> swungOnto(const Reference &ref, uint64_t begin_us,
                                         uint32_t gap_us) const;
  // The swing of `turn` between the command lines `ends`, the nominal
  // mirror's response through `until_us`.
  Swing swingAlong(const Swing::Ends (&ends)[2], const Turn &turn, double gap_us,
                   double until_us) const;
  // The command lines a gap after `row` starting at `t_us` turns between,
  // per axis: the row's from the gap start, the next row's from the gap
  // end; `row_line` receives the row's offset and rate there.
  void gapLines(const Reference &ref, const Raster &r, unsigned row, double t_us,
                Swing::Ends (&out)[2], Vec2 *row_line = nullptr) const;
  // Mirror path through a commanded gap at `t_us`; false when `t_us` is in
  // none.
  bool swingSeries(const Reference &ref, double t_us, Series2 &out) const;
  // The swing of the commanded gap after `row` of raster `ref` starting at
  // `start_us`, between the command lines `from` and `to`; `line` receives
  // the row's offset and rate there.
  Swing &gapSwing(const Reference &ref, unsigned row, double start_us, Swing::Line (&from)[2],
                  Swing::Line (&to)[2], Vec2 (&line)[2]) const;
  // What the mirror of `swing` departs, `into` its start, from the mirror
  // of the line it ends on: the ringing it leaves past its end.
  Series2 ringOf(const Swing &swing, const Swing::Line (&from)[2], const Swing::Line (&to)[2],
                 double into) const;
  // The ringing, at `t_us`, of the commanded turns of piece `i` that end
  // after `since_us`. The planned path drops it where each turn ends; the
  // plant's own response, it inverts to no command, so a blend leaving that
  // path carries it on rather than step its command there.
  Series2 ringsLeft(size_t i, double since_us, double t_us) const;
  // The mirror path a command following `lines` makes, at local time `s`.
  Series2 lineMirror(const Swing::Line (&lines)[2], double s) const;
  // The mirror path through a commanded turn from a drawn path `before` to
  // a drawn path `after`, `into` of `gap_us` in, the turn's command leaving
  // the line `from` and ending on the line `to`: `before` at the turn's
  // start, `after` at its end.
  Series2 swungThrough(const Swing &swing, const Series2 &before, const Series2 &after,
                       const Swing::Line (&from)[2], const Swing::Line (&to)[2], double into,
                       double gap_us) const;
  Vec2 decay(const Piece &p, double t_us) const;
  // What a transfer landing at `land_us` converges to: before landing on a
  // raster, the landing row extended back in time, so no blank is inherited.
  Vec2 approach(const Reference &ref, double t_us, double land_us) const;
  Vec2 approachRate(const Reference &ref, double t_us, double land_us) const;
  // Two scans in step at `begin_us`, of one period or at one phase of theirs:
  // the lane blends from one to the other as both run on, with no approach to
  // a row's start.
  bool inStep(const Reference &from, const Reference &to, uint64_t begin_us) const;
  uint32_t onRow(const Reference &ref, uint64_t begin_us, uint32_t transfer_us) const;
  // How near a row's end a lane neither lands nor leaves: the fitted
  // segment there would span the turn too.
  double rowEndRoom() const { return 4.0 * config_.fit.min_us; }
  Vec2 point(const Target &target, Vec2 offset, double t_us) const;
  // Worst use of the turn caps along the blanks of `shape`, per quantity.
  void turnUse(const Reference &ref, const Shape &shape, const TurnLimits &l,
               double &slew, double &accel) const;
  // Shortest transfer from (x, v) after piece `prev`; when the decay cannot
  // reach `ref` and `blend` is given, a blend may be chosen instead.
  uint32_t transferTime(const Reference &ref, uint64_t begin, Vec2 x, Vec2 v,
                        bool smooth, size_t prev = 0, bool *blend = nullptr) const;
  void knots(uint64_t from, uint64_t until, std::vector<uint64_t> &out) const;
  // Queues `s` from `at`, a tail or where a fit was then.
  void emit(Tail &at, const Segment &s);
  // Starts the last piece's lap at the tail, or ends it a period on; whether
  // it did.
  bool lapped();
  // Forgets the part of an open lap from the tail on.
  void unlap();
  void pin(Piece p);
  Vec2 stop(Vec2 x, Vec2 v, uint64_t at_us) const;

  LaneConfig config_;
  bool model_ = false;
  double inverse_[2][Mirror::MAX_ORDER + 1] = {};
  double delay_[2] = {};
  Vec2 nominal_lag_;
  bool judged_ = false;
  uint32_t lead_us_ = 0;
  uint8_t smooth_ = 2;
  uint32_t min_blend_us_ = 0;
  Tail tail_;
  std::vector<Piece> pieces_;
  std::vector<Window> windows_;
  std::deque<Emitted> history_;
  uint32_t unsent_ = 0;
  uint16_t hint_ = 0;
  Fault fault_ = Fault::None;
  double departure_ = 0;
  uint64_t relands_ = 0;
  uint64_t slows_ = 0;
  uint64_t holds_ = 0;
  // Where the lane last ran out of rescues: a later call faulting there
  // again stops without them.
  uint64_t stuck_ = UINT64_MAX;
  // Segments up to `refitUntil_` are fitted no longer than `refitMaxUs_`.
  uint64_t refitUntil_ = 0;
  uint16_t refitMaxUs_ = 0;
  // Commanded turns by their lines, phases and shaper.
  mutable Memo<std::vector<double>, std::shared_ptr<Swing>> swings_;
  // followedRunUp() by its rate and shortest length.
  mutable Memo<std::array<double, 3>, double> runUps_;
  // drawable() of references that do not move, by their target and shape;
  // shared like `transfers_`.
  using Drawn = Memo<std::vector<double>, Fault>;
  std::shared_ptr<Drawn> drawn_ = std::make_shared<Drawn>();
  // A shape's own series where drawable() samples it, by the shape and its
  // anchor: each frame it is checked in shares them. Shared like `drawn_`.
  using ShapeSamples = std::map<double, Series2>;
  using Samples = Memo<std::vector<double>, ShapeSamples>;
  std::shared_ptr<Samples> shapeSamples_ = std::make_shared<Samples>();
  // Commanded transfers found, by their lines and length; shared with the
  // lane's copies, which plan on the same thread.
  using Transfers = Memo<std::vector<double>, std::shared_ptr<const Swung>>;
  std::shared_ptr<Transfers> transfers_ = std::make_shared<Transfers>();
};

} // namespace Motion
