// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include "Lane.h"
#include <array>

namespace Motion {

constexpr uint8_t LEFT = 1, RIGHT = 2;
// Camera bits as on the wire: bit c is camera c.
constexpr unsigned CAMERAS = 3;
constexpr uint8_t CAMERA_BIT_C = 1, CAMERA_BIT_L = 2, CAMERA_BIT_R = 4;
constexpr uint32_t NO_DEADLINE = UINT32_MAX;

using PerCamera = std::array<uint64_t, CAMERAS>;

struct Visit {
  uint32_t id = 0;
  Reference ref;
  uint8_t eyes = LEFT | RIGHT;
  uint32_t settle_us = 0;
  uint32_t dwell_us = 0;
  // Exposed cameras; 0: the cameras of `eyes`.
  uint8_t cameras = 0;
  // Per camera; 0: the window, which lasts `dwell_us` or the longest pulse.
  uint32_t pulse_us[CAMERAS] = {0, 0, 0};
  // The window opens on a code boundary, anchor + k * period in trigger
  // time, no later than `deadline_us` after the eyes have settled and the
  // cameras are free; otherwise the visit is skipped this round.
  uint32_t code_period_us = 0;
  uint64_t code_anchor_us = 0;
  uint32_t deadline_us = NO_DEADLINE;
  // Per eye (L, R), what a visit draws: the shape with its turns
  // (none: `ref.shape`) and its first row's sweep, in mirror time from the
  // period start.
  Shape shape[2];
  Shape::Sweep sweep[2] = {};
  // A periodic shape is entered where the tour lands it, not on `ref`'s
  // anchor: a raster's period starts a fixed time before its window opens.
  bool free_phase = false;
};

// What held a window past the gap its jump asked for.
enum class Bound : uint8_t { None, Readout, Code, Transfer, Deadline };

struct Exposure {
  uint32_t id;
  uint32_t visit_id;
  uint8_t eyes;
  // Trigger time; a skipped visit carries the window it would have had.
  Window window;
  uint8_t cameras = 0;
  uint32_t pulse_us[CAMERAS] = {0, 0, 0};
  bool skipped = false;
  // The anchor a raster visit is drawn from.
  uint64_t phase_anchor_us = 0;
  // From the eyes closing the window before to this one opening.
  uint32_t jump_us = 0;
  Bound bound = Bound::None;
  // The farthest a mirror of the record's spread strays from the planned
  // path in the window, rad; negative when not predicted this round.
  double stray_rad = -1;
};

// The gap from a visit's eyes closing their window to the next one opening:
// `manual_us`, or in auto (0) `quality` (0–1) times the auto jump, which
// leaves, lands and settles. A gap shorter than the transfer opens the window while the
// mirror is still on its way; only the cameras' readout, a code boundary, a
// fixed-phase row and a deadline's retry hold it longer (Exposure::bound).
struct Jumps {
  uint32_t manual_us = 0;
  double quality = 1;
};

// Ordered visits on both lanes. The eyes of a visit land together; an eye
// that is free earlier starts its transfer earlier. A camera opens again
// only its readout after it closed. Every window holds the command until it
// closes. On a modelled lane the mirror is the plant inverse's path. On a
// judged ideal lane a held visit opens once the nominal plant, driven by the
// planned command, keeps the target within the exposed tolerance through the
// window; any other visit opens one nominal lag after landing, its command
// led by that lag. A raster visit lands on its first row's start, the
// transfer being its flyback, and its window opens on that row's sweep: the
// sweep's start, or the first code boundary after it.
class Tour {
public:
  Tour(Lane &left, Lane &right);

  // Plan `visits` from `at_us`. Exposures opening at or after `at_us` are
  // dropped; firstDropped() names the first.
  // A visit with an undrawable shape, or a raster visit whose period one of
  // its lanes cannot draw, refuses the whole list.
  Fault start(std::vector<Visit> visits, bool repeat, uint64_t at_us);
  // A repeating tour goes on with `visits` behind the visits already planned,
  // none of which changes: from its next place in the list, the first when
  // the list is shorter.
  void succeed(std::vector<Visit> visits);
  Fault extend(uint64_t until_us);
  std::vector<Exposure> take();
  uint32_t firstDropped() const { return dropped_; }
  const std::vector<Exposure> &planned() const { return planned_; }

  // Shortest time from a camera's close to its next open, per camera.
  // Whether free-phase visits search their entry phase; a trial checks
  // that a tour draws, not how fast.
  void setSearch(bool on) { search_ = on; }
  void setReadout(const PerCamera &readout_us);
  void setJumps(const Jumps &jumps) { jumps_ = jumps; }
  // Trigger time from which each camera may open again, after every
  // planned exposure; seed() carries it into a tour on new lanes.
  PerCamera busy() const;
  void seed(const PerCamera &busy_us) { seed_ = busy_us; }
  // Visits on this track aim at its latest sample from their next plan on.
  void retarget(const Track &measured) {
    for (Visit &v : visits_)
      if (v.ref.target.kind == Target::Kind::Track && v.ref.target.track.id == measured.id)
        v.ref.target.track = measured;
  }

private:
  // Makes `visits` the list, keeping the entry phases of one of the same visits.
  void adopt(std::vector<Visit> visits);
  Lane &lane(int eye) { return eye ? right_ : left_; }
  const Lane &lane(int eye) const { return eye ? right_ : left_; }
  // How far a judged lane's command leads its windows: the nominal lag.
  uint64_t trail(int eye) const;
  // Replay the command into the judge up to the eye's free time.
  void warm(int eye);
  void advance(int eye, uint64_t until_us);
  // Earliest open from `from_us` at which the judged mirror stays on the
  // held target of `v` for `dwell_us`.
  uint64_t settled(int eye, const Visit &v, uint64_t leave_us, uint64_t land_us,
                   uint64_t from_us, uint32_t dwell_us);
  // Where a visit's eyes leave from, the references they land on and when,
  // and the earliest its window opens; a raster's window opens `offset_us`
  // after its period start.
  struct Landing {
    Reference ref[2];
    uint64_t leave[2] = {};
    uint64_t land = 0, ready = 0, offset_us = 0;
  };
  // False when the visit is skipped.
  bool plan(const Visit &v);
  Landing pointLanding(const Visit &v, uint32_t dwell_us);
  Landing rowLanding(const Visit &v, uint32_t dwell_us);
  // Moves a raster's period start to the window opening at `open`, which a
  // free-phase raster may delay until every eye's transfer fits.
  void anchorRow(const Visit &v, Landing &l, uint64_t &open);
  // Whether every eye of `v` leaving at `leave` lands on its reference at
  // `land` within the caps.
  bool landsWithin(const Visit &v, const uint64_t (&leave)[2], uint64_t land,
                   const std::array<Reference, 2> &ref);
  // Eye `e`'s reference of `v`, a raster's period starting at `anchor_us`.
  static Reference refOf(const Visit &v, int e, uint64_t anchor_us);
  // Earliest period start of raster visit `v` eye `e` lands on, leaving at
  // `leave_us`.
  uint64_t rowAnchor(const Visit &v, int e, uint64_t leave_us);
  // When eye `e`'s window of `dwell_us` opens after its period start, mirror
  // time.
  static int64_t rowOpen(const Visit &v, int e, uint32_t dwell_us);
  void occupy(const Exposure &x, PerCamera &busy) const;
  // When the eyes of `v` last closed a window.
  uint64_t closed(const Visit &v) const;
  // A gap shorter than auto: the eyes leave as their window closes, landed
  // or not.
  bool quicker() const { return jumps_.manual_us || jumps_.quality < 1; }
  // The window's open by the gap rule (Jumps): the auto gap is the jump of
  // eyes leaving at `left_us` and opening at `auto_open`.
  uint64_t gapped(const Visit &v, uint64_t left_us, uint64_t auto_open) const;
  // A landing by `latest` at which every eye's fitted transfer onto `ref`
  // from `leave` keeps the caps and the range: `wanted`, else the eyes'
  // shortest transfer, else `latest`; 0 when none fits.
  uint64_t quickest(const Visit &v, const std::array<Reference, 2> &ref,
                    const uint64_t (&leave)[2], uint64_t wanted, uint64_t latest);
  // The farthest the record's spread draws eye `e` from `ref` through
  // window `w`, rad, the eye leaving at `leave` and landing at `land`.
  double strays(int e, const Reference &ref, uint64_t leave, uint64_t land, const Window &w);

  Lane &left_, &right_;
  std::vector<Visit> visits_;
  // Entry phase found per free-phase visit, by id: a repeating tour enters
  // each visit from the same one, so the search runs on its first plan.
  std::map<uint32_t, unsigned> entry_;
  bool search_ = true;
  bool repeat_ = false;
  size_t next_ = 0;
  // Rounds since the tour started, its later lists' included.
  size_t round_ = 0;
  uint64_t free_[2] = {0, 0};
  PerCamera readout_{}, seed_{}, busy_{};
  // Skips in a row, and the earliest ready time that would have kept one.
  size_t skips_ = 0;
  uint64_t retry_ = UINT64_MAX, floor_ = 0;
  uint32_t next_id_ = 0, dropped_ = 0;
  size_t taken_ = 0;
  std::vector<Exposure> planned_;
  struct Judge {
    bool on = false;
    uint64_t t_us = 0;
    Mirror::Forward axis[2];
    // At rest at `rest` from `from_us` through the plants, stepped a tick
    // at a time; off when a plant cannot be.
    void start(const Mirror::Plant (&plant)[2], Vec2 rest, uint64_t from_us);
    Vec2 step(Vec2 command) { return {axis[0].step(float(command.x)), axis[1].step(float(command.y))}; }
  } judge_[2];
  // Per eye, the mirrors at the record's spread corners, warmed like the
  // judge, and what each one draws of a moving path beyond the modelled
  // mirror: d per d/µs and per d/µs², per axis.
  struct Stray {
    Judge judge;
    double steady[2][2] = {};
  };
  std::vector<Stray> strays_[2];
  Jumps jumps_;
  void warmStrays(int e, uint64_t until);
  bool strayRound() const;
  void advanceStrays(int e, uint64_t until_us);
};

} // namespace Motion
