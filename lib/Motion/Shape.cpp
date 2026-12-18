// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include "Shape.h"
#include <algorithm>

namespace Motion {

namespace {

constexpr double PI = 3.14159265358979323846;

Vec2 rotate(Vec2 p, double rad) {
  const double c = std::cos(rad), s = std::sin(rad);
  return {c * p.x - s * p.y, s * p.x + c * p.y};
}

// Minimum integrated squared acceleration between two position-velocity
// states over `duration`.
double transfer(double start, double end, double startSpeed, double endSpeed,
                double duration, double f) {
  const double h = f * f * (3 - 2 * f);
  return start + h * (end - start) +
         duration * f * (1 - f) * ((1 - f) * startSpeed - f * endSpeed);
}

long roundHalfUp(double v) { return long(std::floor(v + 0.5)); }

// One axis through a Turn of ramp `t` and coast `tc` from (x0, v0) to
// (x1, v1); the coast speed follows from the displacement.
double coastSpeed(double x0, double v0, double x1, double v1, double t,
                  double tc) {
  return (x1 - x0 - (v0 + v1) * t / 2) / (t + tc);
}

double arc(double x0, double v0, double x1, double v1, double t, double tc,
           double tau) {
  const double vc = coastSpeed(x0, v0, x1, v1, t, tc);
  if (tau <= t)
    return x0 + v0 * tau + (vc - v0) / t * tau * tau / 2;
  if (tau <= t + tc)
    return x0 + (v0 + vc) / 2 * t + vc * (tau - t);
  const double s = 2 * t + tc - tau;
  return x1 - v1 * s + (v1 - vc) / t * s * s / 2;
}

struct Rows {
  const Raster &r;

  uint32_t stride() const { return r.row_us + r.blank_us; }
  uint32_t period() const { return r.rows * stride() + r.flyback_us; }
  double y(unsigned row) const {
    return r.rows == 1 ? 0 : r.amp_y_rad * (2.0 * row / (r.rows - 1) - 1);
  }
  double start(unsigned row) const {
    return r.bidirectional && row % 2 ? r.amp_x_rad : -r.amp_x_rad;
  }
  double end(unsigned row) const { return -start(row); }
  uint32_t gapAfter(unsigned row) const {
    return r.blank_us + (row == r.rows - 1u ? r.flyback_us : 0);
  }
  uint32_t turnRamp() const {
    return uint32_t(std::max(1L, roundHalfUp(r.row_us / 8.0)));
  }
  uint32_t brakeRamp(uint32_t gap) const {
    return gap > 2 * r.ramp_us ? std::min(r.ramp_us, turnRamp()) : 0;
  }
  struct Motion {
    uint32_t in, out;
    double speed;
  };
  Motion motion(unsigned row) const {
    const unsigned previous = (row + r.rows - 1) % r.rows;
    const uint32_t in = gapAfter(previous) == 0 ? turnRamp() : 0;
    const uint32_t out = gapAfter(row) == 0 ? turnRamp() : 0;
    return {in, out, (end(row) - start(row)) / (r.row_us - (in + out) / 2.0)};
  }
  unsigned rowAt(double t) const {
    return std::min<unsigned>(r.rows - 1, unsigned(std::floor(t / stride())));
  }

  Vec2 at(double t) const {
    const unsigned row = rowAt(t);
    const double elapsed = t - double(row) * stride();
    const Motion m = motion(row);
    const double duration = r.row_us;
    if (elapsed <= duration) {
      double x = start(row) + m.speed * (elapsed - m.in / 2.0);
      if (elapsed < m.in)
        x = start(row) + m.speed * elapsed * elapsed / (2.0 * m.in);
      if (elapsed > duration - m.out)
        x = end(row) -
            m.speed * (duration - elapsed) * (duration - elapsed) / (2.0 * m.out);
      return {x, y(row)};
    }
    const unsigned next = (row + 1) % r.rows;
    const double gap = gapAfter(row);
    const double f = (elapsed - duration) / gap, into = elapsed - duration;
    const Turn &turn = turnAfter(row);
    if (turn.active()) {
      const double t = turn.ramp_us, tc = turn.coast_us;
      return {arc(end(row), m.speed, start(next), motion(next).speed, t, tc, into),
              arc(y(row), 0, y(next), 0, t, tc, into)};
    }
    const double from = end(row), to = start(next);
    const double entry = motion(next).speed;
    const double ramp = brakeRamp(gapAfter(row));
    double x = transfer(from, to, m.speed, entry, gap, f);
    if (ramp > 0) {
      const double braked = from + m.speed * ramp / 2;
      const double approach = to - entry * ramp / 2;
      if (into <= ramp)
        x = transfer(from, braked, m.speed, 0, ramp, into / ramp);
      else if (into >= gap - ramp)
        x = transfer(approach, to, 0, entry, ramp, (into - gap + ramp) / ramp);
      else
        x = transfer(braked, approach, 0, 0, gap - 2 * ramp,
                     (into - ramp) / (gap - 2 * ramp));
    }
    return {x, transfer(y(row), y(next), 0, 0, gap, f)};
  }

  double nextRowStart(unsigned row) const {
    return (row + 1.0) * stride() + (row + 1u == r.rows ? r.flyback_us : 0);
  }

  double rowStart(double t) const {
    const unsigned row = rowAt(t);
    return t - double(row) * stride() < r.row_us ? t : nextRowStart(row);
  }

  const Turn &turnAfter(unsigned row) const {
    return row == r.rows - 1u ? r.back : r.turn;
  }

  const char *invalid() const {
    if (r.rows < 1 || r.row_us < 2)
      return "Raster needs at least one row of two microseconds";
    if ((r.turn.active() && r.rows > 1 && r.turn.duration() != r.blank_us) ||
        (r.back.active() && r.back.duration() != gapAfter(r.rows - 1u)))
      return "Raster turn durations must match its blanks";
    for (unsigned row = 0; row < r.rows; row++) {
      const unsigned next = (row + 1) % r.rows;
      if (gapAfter(row) == 0 && (end(row) != start(next) || y(row) != y(next)))
        return row == r.rows - 1u
                   ? "Raster needs a nonzero final blank to return to the first row"
                   : "Raster needs a nonzero row blank to move to the next row";
    }
    return nullptr;
  }

  std::vector<uint32_t> knots() const {
    std::vector<uint32_t> out;
    const uint32_t s = stride(), ramp = turnRamp();
    for (unsigned row = 0; row < r.rows; row++) {
      if (gapAfter(row) == 0) {
        out.push_back(row + 1 < r.rows ? (row + 1) * s + ramp : ramp);
        out.push_back(row * s + r.row_us - ramp);
      }
      const uint32_t gap = gapAfter(row), brake = brakeRamp(gap);
      const Turn &turn = turnAfter(row);
      if (turn.active()) {
        const uint32_t from = row * s + r.row_us;
        if (!turn.parabola) {
          out.push_back(from + turn.ramp_us);
          out.push_back(from + turn.ramp_us + turn.coast_us);
        }
      } else if (brake) {
        out.push_back(row * s + r.row_us + brake);
        out.push_back(row * s + r.row_us + gap - brake);
      }
      out.push_back(row * s);
      out.push_back(row * s + r.row_us);
    }
    const uint32_t P = period();
    out.erase(std::remove_if(out.begin(), out.end(),
                             [&](uint32_t t) { return t == 0 || t >= P; }),
              out.end());
    std::sort(out.begin(), out.end());
    out.erase(std::unique(out.begin(), out.end()), out.end());
    return out;
  }
};

struct Axis {
  double x0, v0, x1, v1;
};

bool parabolic(const Axis (&axes)[2], uint32_t t, uint32_t tc) {
  if (tc)
    return false;
  for (const Axis &a : axes) {
    const double vc = coastSpeed(a.x0, a.v0, a.x1, a.v1, t, tc);
    if (std::fabs(2 * vc - a.v0 - a.v1) > 1e-9 * (std::fabs(a.v0) + std::fabs(a.v1) + 1e-9))
      return false;
  }
  return true;
}

// Largest relative headroom of `turn` under `l`, negative when it exceeds
// a cap.
double headroom(const Axis (&axes)[2], const Turn &turn, const TurnLimits &l) {
  const double t = turn.ramp_us, tc = turn.coast_us;
  double speed[2], accel[2];
  for (int j = 0; j < 2; j++) {
    const Axis &a = axes[j];
    const double vc = coastSpeed(a.x0, a.v0, a.x1, a.v1, t, tc);
    speed[j] = std::max({std::fabs(a.v0), std::fabs(vc), std::fabs(a.v1)});
    accel[j] = std::max(std::fabs(vc - a.v0), std::fabs(a.v1 - vc)) / t;
  }
  const double shortest = turn.shortest();
  const double ramp = turn.parabola ? 2 * t : t;
  const double slew = l.slew_d_per_us - l.slew_rounding_d / shortest;
  const double acceleration = l.accel_d_per_us2 - l.accel_rounding_d / (ramp * ramp);
  double room = 1;
  for (int i = 0; i < 2; i++) {
    const double v = l.gain[i][0] * speed[0] + l.gain[i][1] * speed[1];
    const double a = l.gain[i][0] * accel[0] + l.gain[i][1] * accel[1];
    room = std::min({room, 1 - v / slew, 1 - a / acceleration});
  }
  return slew > 0 && acceleration > 0 ? room : -1;
}

// The ramp with the most headroom for a gap of `T`: a coarse scan, then
// the neighbourhood of its best ramp.
bool turnOf(const Axis (&axes)[2], uint32_t T, const TurnLimits &l, Turn &out) {
  const uint32_t lo = (l.min_phase_us + 1) / 2, hi = T / 2;
  if (hi < lo)
    return false;
  const auto make = [&](uint32_t t) {
    Turn turn{t, T - 2 * t};
    turn.parabola = parabolic(axes, t, turn.coast_us);
    return turn;
  };
  const auto room = [&](uint32_t t) {
    const Turn turn = make(t);
    return turn.shortest() < l.min_phase_us ? -2.0 : headroom(axes, turn, l);
  };
  const uint32_t step = std::max<uint32_t>(1, (hi - lo) / 1024);
  uint32_t best = lo;
  double top = room(lo);
  const auto consider = [&](uint32_t t) {
    const double r = room(t);
    if (r > top) {
      top = r;
      best = t;
    }
  };
  for (uint32_t t = lo; t <= hi; t += step)
    consider(t);
  const uint32_t from = best > lo + step ? best - step : lo;
  const uint32_t to = std::min(hi, best + step);
  for (uint32_t t = from; t <= to; t++)
    consider(t);
  if (top < 0)
    return false;
  out = make(best);
  return true;
}

// Shortest gap with a feasible turn. Gaps are searched in even
// microseconds so a single parabola always splits into whole ramps.
bool fastestTurn(const Axis (&axes)[2], const TurnLimits &l, Turn &out) {
  constexpr uint32_t LONGEST = 1u << 20;
  uint32_t lo = std::max<uint32_t>(1, (l.min_phase_us + 1) / 2), hi = lo;
  while (!turnOf(axes, 2 * hi, l, out)) {
    if (hi >= LONGEST)
      return false;
    lo = hi;
    hi *= 2;
  }
  while (hi - lo > 1) {
    const uint32_t mid = lo + (hi - lo) / 2;
    Turn probe;
    (turnOf(axes, 2 * mid, l, probe) ? hi : lo) = mid;
  }
  return turnOf(axes, 2 * lo, l, out) || turnOf(axes, 2 * hi, l, out);
}

void gapAxes(const Rows &g, unsigned row, Axis (&axes)[2]) {
  const unsigned next = (row + 1) % g.r.rows;
  axes[0] = {g.end(row), g.motion(row).speed, g.start(next), g.motion(next).speed};
  axes[1] = {g.y(row), 0, g.y(next), 0};
}

// Minimum turns for rows of `row_us`; the back gap lasts at least `back_us`.
bool turnsFor(Raster &r, uint32_t row_us, uint32_t back_us, const TurnLimits &l) {
  r.row_us = row_us;
  r.blank_us = r.flyback_us = 1;
  r.turn = r.back = {};
  const Rows g{r};
  Axis axes[2];
  Turn inner, back;
  if (r.rows > 1) {
    gapAxes(g, 0, axes);
    if (!fastestTurn(axes, l, inner))
      return false;
  }
  gapAxes(g, r.rows - 1u, axes);
  if (!fastestTurn(axes, l, back))
    return false;
  const uint32_t least = std::max(back_us, r.rows > 1 ? inner.duration() : 0);
  if (back.duration() < least && !turnOf(axes, least, l, back))
    return false;
  r.turn = inner;
  r.back = back;
  r.blank_us = inner.duration();
  r.flyback_us = back.duration() - r.blank_us;
  return true;
}

} // namespace

bool fastestTurns(Raster &r, const TurnLimits &l, uint32_t period_us) {
  Raster out = r;
  if (!period_us) {
    if (!turnsFor(out, r.row_us, 0, l))
      return false;
    r = out;
    return true;
  }
  const auto rowsAndTurns = [&](const Raster &p) {
    return uint64_t(p.rows) * p.row_us + uint64_t(p.rows - 1u) * p.blank_us;
  };
  const auto fits = [&](uint32_t row_us) {
    Raster probe = r;
    return turnsFor(probe, row_us, 0, l) &&
           rowsAndTurns(probe) + probe.back.duration() <= period_us;
  };
  uint32_t lo = 1, hi = period_us / r.rows;
  while (lo < hi) {
    const uint32_t mid = lo + (hi - lo + 1) / 2;
    if (fits(mid))
      lo = mid;
    else
      hi = mid - 1;
  }
  for (uint32_t row_us = lo; row_us >= 2 && row_us + 64 > lo; row_us--) {
    Raster probe = r;
    if (!turnsFor(probe, row_us, 0, l) || rowsAndTurns(probe) >= period_us)
      continue;
    const uint32_t back_us = uint32_t(period_us - rowsAndTurns(probe));
    if (turnsFor(probe, row_us, back_us, l) &&
        rowsAndTurns(probe) + probe.back.duration() == period_us) {
      r = probe;
      return true;
    }
  }
  return false;
}

Shape Shape::ellipse(const Motion::Ring &r) {
  Shape s;
  s.kind = Kind::Ring;
  s.ring = r;
  return s;
}

Shape Shape::grid(const Motion::Raster &r) {
  Shape s;
  s.kind = Kind::Raster;
  s.raster = r;
  return s;
}

Shape Shape::line(double amp_rad, uint32_t sweep_us, uint32_t turn_us,
                  double axis_rad) {
  return grid({2, sweep_us, turn_us, 0, amp_rad, 0, axis_rad, true});
}

Shape Shape::snake(uint16_t rows, uint32_t row_us, uint32_t blank_us,
                   uint32_t flyback_us, double amp_x_rad, double amp_y_rad,
                   uint32_t ramp_us) {
  return grid({rows, row_us, blank_us, flyback_us, amp_x_rad, amp_y_rad, 0,
               true, ramp_us});
}

Shape Shape::rasterScan(uint16_t rows, uint32_t row_us, uint32_t blank_us,
                        uint32_t flyback_us, double amp_x_rad,
                        double amp_y_rad, uint32_t ramp_us) {
  return grid({rows, row_us, blank_us, flyback_us, amp_x_rad, amp_y_rad, 0,
               false, ramp_us});
}

uint32_t Shape::period() const {
  switch (kind) {
  case Kind::Ring:
    return ring.period_us;
  case Kind::Raster:
    return Rows{raster}.period();
  default:
    return 0;
  }
}

Vec2 Shape::offset(double t) const {
  switch (kind) {
  case Kind::Ring: {
    const double phi = 2 * PI * t / ring.period_us;
    const double ratio = std::min(std::max(ring.ratio, 0.0), 1.0);
    const Vec2 p = rotate({ring.amp_rad * std::cos(phi),
                           ratio * ring.amp_rad * std::sin(phi)},
                          ring.axis_rad);
    return ring.invert ? p * -1.0 : p;
  }
  case Kind::Raster:
    return rotate(Rows{raster}.at(t), raster.axis_rad);
  default:
    return {};
  }
}

double Shape::rowStart(double t) const {
  return kind == Kind::Raster ? Rows{raster}.rowStart(t) : t;
}

bool Shape::blank(double t) const {
  if (kind != Kind::Raster)
    return false;
  const Rows rows{raster};
  return t - double(rows.rowAt(t)) * rows.stride() >= raster.row_us;
}

std::vector<uint32_t> Shape::knots() const {
  return kind == Kind::Raster ? Rows{raster}.knots() : std::vector<uint32_t>{};
}

const char *Shape::invalid() const {
  switch (kind) {
  case Kind::Ring:
    return ring.period_us < 2 ? "Ring period must be at least 2 us" : nullptr;
  case Kind::Raster:
    return Rows{raster}.invalid();
  default:
    return nullptr;
  }
}

} // namespace Motion
