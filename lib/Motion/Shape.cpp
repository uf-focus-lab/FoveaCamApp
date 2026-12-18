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

  const char *invalid() const {
    if (r.rows < 1 || r.row_us < 2)
      return "Raster needs at least one row of two microseconds";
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
      if (brake) {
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

} // namespace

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
