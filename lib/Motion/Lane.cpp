// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include "Lane.h"


namespace Motion {

namespace {

// A fit evaluates the path again where the segments it tries and joins
// share samples: the latest values are kept while the plan stands.
struct LanePath {
  Lane *lane;
  mutable std::array<std::pair<double, Vec2>, 48> recent;
  mutable size_t next = 0, held = 0;
  Vec2 at(double t) const {
    for (size_t i = 0; i < held; i++)
      if (recent[i].first == t)
        return recent[i].second;
    const Vec2 v = lane->at(t);
    recent[next] = {t, v};
    next = (next + 1) % recent.size();
    held = std::min(held + 1, recent.size());
    return v;
  }
  double tolerance(double t) const { return lane->tolerance(t); }
  std::complex<double> pole(int axis) const { return lane->mode(axis); }
};

double phase(double t, uint64_t anchor, uint32_t period) {
  const double local = std::fmod(t - double(anchor), double(period));
  return local < 0 ? local + period : local;
}

Vec2 rotated(Vec2 p, double rad) {
  const double c = std::cos(rad), s = std::sin(rad);
  return {c * p.x - s * p.y, s * p.x + c * p.y};
}

bool shaped(const Reference &r) {
  return r.shape.kind != Shape::Kind::None && r.target.kind != Target::Kind::Code &&
         r.shape.period() > 0;
}

bool rastered(const Reference &r) { return shaped(r) && r.shape.kind == Shape::Kind::Raster; }

// A raster on a still target: its gaps may be commanded turns.
bool stillRaster(const Reference &r) {
  return rastered(r) && r.target.kind != Target::Kind::Track;
}

Series2 cubic(const Cubic2 &m, const Series2 &p) {
  const Series &x = p.x, &y = p.y;
  const Series xx = x * x, yy = y * y, xy = x * y;
  const Series terms[9] = {xx * x, xx * y, x * yy, yy * y, xx, xy, yy, x, y};
  Series2 out = Series2::constant({m.x[9], m.y[9]});
  for (int i = 0; i < 9; i++) {
    out.x = out.x + terms[i] * double(m.x[i]);
    out.y = out.y + terms[i] * double(m.y[i]);
  }
  return out;
}

Series2 eye(const Geometry &g, Series2 direction, double distance_mm, Eye which) {
  const double sign = which == Eye::L ? 1 : -1;
  if (distance_mm > 0 && distance_mm < PARALLEL) {
    const Series x = tan(direction.x) * distance_mm;
    direction.x = atan2(x + sign * g.baseline_mm / 2, Series::constant(distance_mm));
  }
  direction.y = direction.y + sign * g.shift_rad;
  return direction;
}

Series2 trackSeries(const Track &track, double t) {
  const double age = t - double(track.t_ref_us);
  Series moved = Series::line(age, 1);
  if (age > track.max_age_us) {
    const double over = age - track.max_age_us;
    if (over >= track.brake_us)
      moved = Series::constant(track.max_age_us + track.brake_us / 2.0);
    else {
      const Series tau = Series::line(over / track.brake_us, 1.0 / track.brake_us);
      moved = (tau - blendIntegral(BRAKE_ORDER, tau)) * double(track.brake_us) +
              double(track.max_age_us);
    }
  }
  return {moved * (track.velocity.x / 1e6) + track.direction.x,
          moved * (track.velocity.y / 1e6) + track.direction.y};
}

// What another alignment of the fitted segments may add at the mirror: an
// inverted plant passes the fit's ripple, a filtered one smooths it away.
constexpr double FIT_RIPPLE_D = 0.25, FILTERED_RIPPLE_D = 0.02;

// Ringing a tour's turn may leave at any plant the record allows, and how
// close the nominal mirror is to the next row where the turn ends, d. A
// scan's turns take what its sweeps are held to for both.
constexpr double SWING_RINGING_D = 0.5, SWING_SETTLED_D = 1.0;
// Halves the span between a value that fits and one that does not, either
// the larger, until it is no wider than `resolution(lower, upper)`.
template <class Fits, class Resolution>
void bisect(uint32_t &fits, uint32_t &fails, const Fits &fit, const Resolution &resolution) {
  for (;;) {
    const uint32_t lo = std::min(fits, fails), hi = std::max(fits, fails);
    if (hi - lo <= resolution(lo, hi))
      return;
    const uint32_t mid = lo + (hi - lo) / 2;
    (fit(mid) ? fits : fails) = mid;
  }
}

// A turn's quality: the lane's, no lower than 0.1, so a turn's ringing stays
// bounded where a tour's gap closes to nothing.
double turnQuality(const LaneConfig &c) { return std::max(c.quality, 0.1); }
double turnRinging(const LaneConfig &c) {
  return c.loosening * (c.scan_turns ? c.tolerance.scan_d - FIT_RIPPLE_D : SWING_RINGING_D) / turnQuality(c);
}
double turnSettled(const LaneConfig &c) {
  return c.loosening * (c.scan_turns ? c.tolerance.scan_d - FIT_RIPPLE_D : SWING_SETTLED_D) / turnQuality(c);
}

} // namespace

// The command line of axis `axis` through the command `c`.
static Swing::Line lineOf(const Vec2 (&c)[5], int axis) {
  return {axis ? c[0].y : c[0].x, axis ? c[1].y : c[1].x, 0};
}

double Reference::local(double t) const { return phase(t, phase_anchor_us, shape.period()); }

void Lane::setQuality(double quality) { config_.quality = quality; }

void Lane::setScanTurns(bool scan) { config_.scan_turns = scan; }

Lane::Lane(const LaneConfig &config) : config_(config) {
  int order = 0;
  double lead = 0;
  for (int a = 0; a < 2; a++) {
    const Mirror::Plant &p = config_.plant[a];
    model_ = model_ || !p.ideal();
    order = std::max(order, Mirror::inverse(p, inverse_[a]));
    delay_[a] = p.delay_us > 0 ? p.delay_us : 0;
    lead = std::max(lead, delay_[a]);
  }
  lead_us_ = uint32_t(std::ceil(lead));
  for (int a = 0; a < 2; a++) {
    const Mirror::Plant &p = config_.nominal[a];
    double c[Mirror::MAX_ORDER + 1];
    Mirror::inverse(p, c);
    (a ? nominal_lag_.y : nominal_lag_.x) = c[1] + (p.delay_us > 0 ? p.delay_us : 0);
    judged_ = judged_ || !p.ideal();
  }
  config_.fit.precise = config_.fit.precise || model_;
  // A cubic spans at most two thirds of a resonance period: longer fit
  // errors fall into the resonance band.
  for (const Mirror::Plant &p : config_.plant)
    if (p.resonance_hz > 0) {
      const double span = 1e6 / (1.5 * p.resonance_hz);
      config_.fit.max_us = uint16_t(std::min<double>(config_.fit.max_us, span));
      min_blend_us_ = std::max(min_blend_us_,
                               uint32_t(std::ceil(config_.blend_periods * 1e6 / p.resonance_hz)));
    }
  smooth_ = uint8_t(model_ ? std::max(order + 1, 2) : 2);
  reset({}, 0, 0);
}

void Lane::reset(Point16 held, uint64_t t_us, uint32_t next_seq) {
  tail_ = {held, Join::rest(), t_us, next_seq};
  pieces_.assign(1, Piece::standing(t_us, {double(held.x), double(held.y)}));
  windows_.clear();
  history_.clear();
  unsent_ = next_seq;
  hint_ = 0;
  fault_ = Fault::None;
}

Vec2 Lane::reference(const Reference &r, double t) const {
  return point(r.target,
               shaped(r) ? r.shape.offset(r.local(t))
                         : Vec2{},
               t);
}

namespace {

// How far before landing a raster's approach has run along its first row,
// over the row's rate times the run-up, `u` run-ups before landing: its rate
// easing to rest as smoothly as a blend of `order`, at rest before. The
// command inverts the plant, so a rougher easing would step it where the
// easing begins.
template <class T> T eased(int order, const T &s) { return s - blendIntegral(order, s); }

// The share of the slew and acceleration caps a shape on a track may use.
constexpr double TRACK_HEADROOM = 0.85;
// Track speed, rad/s, below which a lane that cannot follow its track stops
// slowing its frame and faults.
constexpr double TRACK_SLOWEST = 1e-4;
// A raster's run-up eases in over at least this many periods of the
// slowest modelled resonance.
constexpr double RUN_UP_PERIODS = 2;
constexpr unsigned MAX_RESCUES = 16;
// How far, d (and d/ms), the line a turn leaves may move before the turn is
// found again.
constexpr double SWING_LINE_D = 1e-3;

template <class T> T alongApproach(int order, const T &u, double u0) {
  return u0 < 1 ? eased(order, u) : u * 0.0 + 0.5;
}

// Peak of the second derivative of `eased`, at s = 1/2: (2n+1)! / (n!² 4ⁿ).
double alongCurvature(int order) {
  double peak = 1;
  for (int j = 1; j <= order; j++)
    peak *= (2.0 * j + 1) / (2.0 * j);
  return peak;
}

} // namespace

double Lane::runUp(const Reference &r, double land) const {
  const double local = r.local(land);
  const Vec2 from = point(r.target, r.shape.offset(local), land);
  const Vec2 rate = point(r.target, r.shape.offset(local + 1), land) - from;
  // Long enough to leave little resonance energy in a mirror off its record,
  // and to use at most a quarter of the acceleration cap.
  double settled = std::max(double(min_blend_us_), 4.0 * config_.fit.min_us);
  for (const Mirror::Plant &p : config_.plant)
    if (p.resonance_hz > 0)
      settled = std::max(settled, RUN_UP_PERIODS * 1e6 / p.resonance_hz);
  return followedRunUp(rate,
                       std::max(settled, 4 * alongCurvature(smooth_) * peak(rate) / config_.limits.accel()));
}

double Lane::followedRunUp(Vec2 rate, double us) const {
  if (!model_)
    return us;
  const std::array<double, 3> key{rate.x, rate.y, us};
  if (const double *found = runUps_.find(key))
    return *found;
  const Limits &l = config_.limits;
  const auto followed = [&](double F) {
    constexpr int SAMPLES = 64;
    for (int i = 1; i < SAMPLES; i++) {
      const Series along = eased(smooth_, Series::line(double(i) / SAMPLES, -1 / F));
      const Series2 y{along * (-rate.x * F), along * (-rate.y * F)};
      Vec2 c[5];
      commandOf(y, c);
      if (peak(c[1]) > config_.slew_margin * l.slew() ||
          fittedAccel(c) > config_.accel_margin * l.accel() || peak(c[4]) > fitSnap())
        return false;
    }
    return true;
  };
  constexpr double GROWTH = 1.05;
  double F = us;
  for (int k = 0; k < 64 && !followed(F); k++)
    F *= GROWTH;
  return runUps_.put(key, 256) = F;
}

Vec2 Lane::approach(const Reference &r, double t, double land) const {
  if (!approaching(r, t, land))
    return reference(r, t);
  const double local = r.local(land);
  const Vec2 from = r.shape.offset(local), rate = r.shape.offset(local + 1) - from;
  // An ideal lane decays onto the row's line itself.
  if (!model_)
    return point(r.target, from - rate * (land - t), t);
  const double us = runUp(r, land), u = (land - t) / us;
  return point(r.target, from - rate * (us * alongApproach(smooth_, u, u)), t);
}

Vec2 Lane::point(const Target &target, Vec2 offset, double t) const {
  const auto toD = [&](Vec2 angle) { return voltsToD(config_.model.volts(angle)); };
  switch (target.kind) {
  case Target::Kind::Code:
    return target.value;
  case Target::Kind::Volts:
    return voltsToD(target.value + offset);
  case Target::Kind::Angle:
    return toD(target.value + offset);
  case Target::Kind::Direction:
    return toD(config_.geometry.eye(target.value + offset, target.distance_mm,
                                    config_.eye));
  case Target::Kind::Track:
    return toD(config_.geometry.eye(target.track.at(t) + offset,
                                    target.track.distance_mm, config_.eye));
  }
  return {};
}

Vec2 Lane::approachRate(const Reference &ref, double t, double land) const {
  struct {
    const Lane *lane;
    const Reference &ref;
    double land;
    Vec2 at(double t) const { return lane->approach(ref, t, land); }
  } path{this, ref, land};
  return detail::rate(path, t, 1);
}

Vec2 Lane::decay(const Piece &p, double t) const {
  if (p.transfer_us == 0)
    return {};
  const double u = (t - double(p.begin_us)) / p.transfer_us;
  if (u >= 1)
    return {};
  return p.e0 * (1 - p.progress(u)) +
         p.ev0 * (double(p.transfer_us) * launchBasis(u));
}

Vec2 Lane::decayed(const Piece &p, double t) const {
  return approach(p.ref, t, double(p.begin_us) + p.transfer_us) + decay(p, t);
}

Vec2 Lane::value(size_t i, double t) const {
  const Piece &p = pieces_[i];
  return model_ || p.blend ? series(i, t).value() : decayed(p, t);
}

Series2 Lane::series(size_t i, double t) const {
  const Piece &p = pieces_[i];
  if (!model_ && !p.blend) {
    const Vec2 a = decayed(p, t - 1), b = decayed(p, t), c = decayed(p, t + 1);
    Series2 out = Series2::line(b, (c - a) / 2.0);
    out.x.c[2] = (c.x - 2 * b.x + a.x) / 2;
    out.y.c[2] = (c.y - 2 * b.y + a.y) / 2;
    return out;
  }
  const double land = double(p.begin_us) + p.transfer_us;
  if (p.swung && t < land) {
    const double into = t - double(p.begin_us), gap = land - double(p.begin_us);
    const Swung &s = *p.swung;
    const Series2 before = Series2::line(s.from + s.rate * into, s.rate);
    Swing::Line from[2];
    fromLines(s, from);
    if (s.run_up > 0) {
      const double settled = s.turn.duration();
      const Series2 drawn = approachSeries(p.ref, t, land);
      if (into >= settled)
        return drawn;
      const Series2 rest = approachSeries(p.ref, land - s.run_up, land);
      return swungThrough(s.swing, before, rest, from, s.onto, into, settled) + (drawn - rest);
    }
    const Series2 o = p.ref.shape.series(0);
    const Series2 row = Series2::line(o.value() + o.derivative(1) * (into - gap), o.derivative(1));
    return swungThrough(s.swing, before, pointSeries(p.ref.target, row, t), from, s.onto, into,
                        gap);
  }
  const bool onward = p.blend && i > 0 && inStep(pieces_[i - 1].ref, p.ref, p.begin_us);
  const Series2 next = onward ? referenceSeries(p.ref, t) : approachSeries(p.ref, t, land);
  if (!p.blend || i == 0 || t >= land)
    return next;
  const Series2 prev = series(i - 1, t) + ringsLeft(i - 1, double(p.begin_us), t);
  const double T = p.transfer_us;
  const Series s = blendStep(smooth_, Series::line((t - double(p.begin_us)) / T, 1 / T));
  return prev + (next - prev) * s;
}

Series2 Lane::referenceSeries(const Reference &r, double t) const {
  if (Series2 swung; model_ && swingSeries(r, t, swung))
    return swung;
  return pointSeries(r.target,
                     shaped(r) ? r.shape.series(r.local(t))
                               : Series2{},
                     t);
}

bool Lane::approaching(const Reference &r, double t, double land) {
  return rastered(r) && t < land && r.shape.raster.blank_us + r.shape.raster.flyback_us != 0;
}

Lane::Landing Lane::landingOn(const Reference &r, double land) const {
  return {r.shape.series(r.local(land)),
          model_ ? runUp(r, land) : 1};
}

Series2 Lane::approachSeries(const Reference &r, double t, double land) const {
  if (!approaching(r, t, land))
    return referenceSeries(r, t);
  return approachSeries(r, t, land, landingOn(r, land));
}

Series2 Lane::approachSeries(const Reference &r, double t, double land,
                             const Landing &landing) const {
  if (!approaching(r, t, land))
    return referenceSeries(r, t);
  const Series2 &at = landing.at;
  const Vec2 rate = at.derivative(1);
  const double F = landing.run_up, u0 = (land - t) / F;
  const Series along = model_ ? alongApproach(smooth_, Series::line(u0, -1 / F), u0)
                              : Series::line(u0, -1 / F);
  const Series2 row{Series::constant(at.value().x) - along * (rate.x * F),
                    Series::constant(at.value().y) - along * (rate.y * F)};
  return pointSeries(r.target, row, t);
}

Series2 Lane::pointSeries(const Target &target, const Series2 &offset, double t) const {
  const EyeModel &m = config_.model;
  const auto toD = [&](const Series2 &angle) {
    return (m.raw ? angle : cubic(m.a2v, angle - m.drift)) * D_PER_VOLT;
  };
  switch (target.kind) {
  case Target::Kind::Code:
    return Series2::constant(target.value);
  case Target::Kind::Volts:
    return (offset + target.value) * D_PER_VOLT;
  case Target::Kind::Angle:
    return toD(offset + target.value);
  case Target::Kind::Direction:
    return toD(eye(config_.geometry, offset + target.value, target.distance_mm, config_.eye));
  case Target::Kind::Track:
    return toD(eye(config_.geometry, trackSeries(target.track, t) + offset,
                   target.track.distance_mm, config_.eye));
  }
  return {};
}

void Lane::commandOf(const Series2 &y, Vec2 (&c)[5]) const {
  inverse(y, 0, c);
  inverse(y, 1, c);
}

void Lane::fromLines(const Swung &s, Swing::Line (&out)[2]) const {
  out[0] = {s.from.x + inverse_[0][1] * s.rate.x, s.rate.x, 0};
  out[1] = {s.from.y + inverse_[1][1] * s.rate.y, s.rate.y, 0};
}

void Lane::inverse(const Series2 &y, int axis, Vec2 (&c)[5]) const {
  const Series &s = axis ? y.y : y.x;
  for (int j = 0; j < 5; j++) {
    double v = 0;
    for (int k = 0; k <= Mirror::MAX_ORDER && k + j < Series::N; k++)
      if (inverse_[axis][k] != 0)
        v += inverse_[axis][k] * s.derivative(k + j);
    (axis ? c[j].y : c[j].x) = v;
  }
}

void Lane::command(double t, Vec2 (&c)[3]) {
  primeUntil(t + lead_us_);
  Vec2 all[5];
  if (delay_[0] == delay_[1]) {
    const double m = t + delay_[0];
    const Series2 y = series(active(m), m);
    commandOf(y, all);
  } else {
    for (int a = 0; a < 2; a++) {
      const double m = t + delay_[a];
      inverse(series(active(m), m), a, all);
    }
  }
  for (int j = 0; j < 3; j++)
    c[j] = all[j];
}

double Lane::fittedAccel(const Vec2 (&c)[5]) const {
  const double T = config_.fit.min_us;
  return peak(c[2]) + T * T / 12 * peak(c[4]) + 6 / (T * T);
}

double Lane::fitSnap() const {
  const double T = 0.8 * config_.fit.min_us, room = 0.9 * config_.tolerance.exposed_d - 0.5;
  return room > 0 ? room * 384 / (T * T * T * T) : 1e300;
}

Vec2 Lane::mirror(double t) {
  primeUntil(t);
  return value(active(t), t);
}

Vec2 Lane::lag() const {
  if (!model_)
    return nominal_lag_;
  return {inverse_[0][1] + delay_[0], inverse_[1][1] + delay_[1]};
}

size_t Lane::active(double t) const {
  size_t i = 0;
  while (i + 1 < pieces_.size() && double(pieces_[i + 1].begin_us) <= t)
    i++;
  return i;
}

size_t Lane::preceding(double t) const {
  size_t i = 0;
  while (i + 1 < pieces_.size() && double(pieces_[i + 1].begin_us) < t)
    i++;
  return i;
}

bool Lane::decayFits(const Reference &ref, uint64_t begin, Vec2 x, Vec2 v, bool smooth,
                     uint32_t nominal, bool alone) const {
  const Limits &l = config_.limits;
  const uint32_t T = onRow(ref, begin, nominal);
  const double land = double(begin) + T;
  const Vec2 ev0 = v - approachRate(ref, double(begin), land);
  Piece p = Piece::landing(begin, ref, T);
  p.smooth = smooth;
  p.e0 = x - approach(ref, double(begin), land);
  p.ev0 = ev0;
  p.progress = smooth ? Transfer{} : Transfer::of(T, config_.ramp_us);
  const int n = int(std::ceil(T / std::min(T / 64.0, 250.0)));
  const double h = double(T) / n, t0 = double(begin);
  double slew = 0, accel = 0, ownSlew = 0, ownAccel = 0, extent = 0;
  Vec2 a = decayed(p, t0), b = decayed(p, t0 + h);
  Vec2 da = decay(p, t0), db = decay(p, t0 + h);
  double refSlew = 0, refAccel = 0;
  Vec2 ra = a - da, rb = b - db;
  for (int i = 1; i <= n; i++) {
    const double t = t0 + (i + 1) * h;
    const Vec2 c = decayed(p, t), dc = decay(p, t), rc = c - dc;
    extent = std::max(extent, peak(b));
    slew = std::max(slew, peak(c - a) / (2 * h));
    accel = std::max(accel, peak(c - b * 2.0 + a) / (h * h));
    ownSlew = std::max(ownSlew, peak(dc - da) / (2 * h));
    ownAccel = std::max(ownAccel, peak(dc - db * 2.0 + da) / (h * h));
    refSlew = std::max(refSlew, peak(rc - ra) / (2 * h));
    refAccel = std::max(refAccel, peak(rc - rb * 2.0 + ra) / (h * h));
    a = b, b = c, da = db, db = dc, ra = rb, rb = rc;
  }
  const double moving = std::min(peak(v) * 1.001, config_.turn_margin * l.slew());
  // From outside the range, it may come back.
  const bool own = extent <= std::max(double(l.range_d), peak(x) + 1) &&
                   ownSlew <= std::max(config_.slew_margin * l.slew(), moving) &&
                   ownAccel <= config_.accel_margin * l.accel();
  // Alone, the decay keeps the margins and the whole path the caps less the
  // turn margin.
  if (alone)
    return own && slew <= config_.turn_margin * l.slew() &&
           accel <= config_.turn_margin * l.accel();
  const double slewCap = std::max({config_.slew_margin * l.slew(), moving,
                                   std::min(refSlew, config_.turn_margin * l.slew())});
  const double accelCap = std::max(config_.accel_margin * l.accel(),
                                   std::min(refAccel, config_.turn_margin * l.accel()));
  return own && slew <= slewCap && accel <= accelCap;
}

// Scans of two periods are in step within this part of a period.
constexpr double IN_STEP = 0.05;

bool Lane::inStep(const Reference &from, const Reference &to, uint64_t begin) const {
  if (!model_ || !config_.scan_turns || !stillRaster(from) || !stillRaster(to))
    return false;
  const double P = from.shape.period(), Q = to.shape.period();
  if (P == Q)
    return true;
  const double apart = from.local(double(begin)) / P - to.local(double(begin)) / Q;
  return from.shape.raster.rows == to.shape.raster.rows && std::fabs(std::remainder(apart, 1.0)) <= IN_STEP;
}

// A blend waits this long for one that keeps the margins.
constexpr uint32_t PATIENCE_US = 64'000;
// What a longer blend may use of what the paths it joins use.
constexpr double EXCESS = 1.05;

bool Lane::blendFits(const Reference &ref, uint64_t begin, size_t prev, uint32_t T) const {
  return blendKeeps(ref, begin, prev, T, false) ||
         (model_ && T >= PATIENCE_US && blendKeeps(ref, begin, prev, T, true));
}

// The command of a blend from piece `prev` onto `ref` keeps within the
// margins, or within what the two paths it joins use themselves up to the
// turn margin. A `loose` one keeps, at every sample, within the margins or
// EXCESS of what the paths use there: a long enough one always does.
bool Lane::blendKeeps(const Reference &ref, uint64_t begin, size_t prev, uint32_t nominal,
                      bool loose) const {
  const Limits &l = config_.limits;
  const bool onward = inStep(pieces_[prev].ref, ref, begin);
  const uint32_t T = onward ? nominal : onRow(ref, begin, nominal);
  const double t0 = double(begin), land = t0 + T;
  const int n = std::min(300, std::max(32, int(T / 200)));
  const auto at = [&](int i) { return t0 + double(T) * i / n; };
  // A blend may use what the paths it joins use, which may be the turn
  // margin itself: their inverted mix overshoots that by a hair.
  const double hair = model_ ? 1.005 : 1.0, cap = (1 + config_.turn_margin) / 2;
  double use[5] = {}, rest = 0;
  // From outside the range, a blend may come back.
  double range = l.range_d;
  const Landing landing = !onward && approaching(ref, t0, land) ? landingOn(ref, land) : Landing{};
  // The joined paths at each sample, which the second pass judges alone.
  std::vector<std::pair<Series2, Series2>> joined;
  joined.reserve(size_t(n) + 1);
  const auto within = [&](double t, Vec2 (&c)[5], bool sample) {
    const Series2 from = series(prev, t) + ringsLeft(prev, t0, t),
                  to = onward ? referenceSeries(ref, t) : approachSeries(ref, t, land, landing);
    if (sample)
      joined.push_back({from, to});
    const Series s = blendStep(smooth_, Series::line((t - t0) / T, 1.0 / T));
    const Series2 mirror = from + (to - from) * s;
    commandOf(mirror, c);
    for (int j = 0; j < 5; j++)
      use[j] = std::max(use[j], peak(c[j]));
    // The mirror stays within the range, and so do a brake and a turn onto
    // a new target from any command of the blend; the command between them
    // may use the headroom.
    rest = std::max({rest, peak(mirror.value()), peak(brakeRest(c[0], c[1])),
                     peak(turnRest(c[0], c[1]))});
    use[2] = std::max(use[2], fittedAccel(c));
    if (t == t0)
      range = std::max({range, use[0] + 1, rest + 1});
    if (loose) {
      Vec2 a[5], b[5];
      commandOf(from, a);
      commandOf(to, b);
      const auto room = [](double limit, double x, double y) { return std::max({limit, x, y}); };
      return peak(c[0]) <= range + l.headroom_d && peak(mirror.value()) <= range &&
             peak(brakeRest(c[0], c[1])) <= range &&
             peak(turnRest(c[0], c[1])) <=
                 room(range, peak(turnRest(a[0], a[1])), peak(turnRest(b[0], b[1]))) &&
             peak(c[1]) <= room(config_.slew_margin * l.slew(), EXCESS * peak(a[1]), EXCESS * peak(b[1])) &&
             fittedAccel(c) <= room(config_.accel_margin * l.accel(), EXCESS * fittedAccel(a), EXCESS * fittedAccel(b));
    }
    return use[0] <= range + l.headroom_d && rest <= range && use[1] <= cap * l.slew() &&
           use[2] <= cap * l.accel();
  };
  // Between samples the rate and acceleration may rise by what their own
  // derivatives carry them over a step: a step that could reach a cap from
  // either end is sampled finer, as fine as that rise needs.
  const double h = double(T) / n;
  constexpr int FINEST = 16;
  const auto steps = [&](const Vec2 (&c)[5]) {
    const double slew = cap * l.slew() - peak(c[1]), accel = cap * l.accel() - fittedAccel(c);
    const auto rise = [&](double d1, double d2, double room) {
      if (d1 * h + d2 * h * h / 2 <= room)
        return 1;
      if (room <= 0)
        return FINEST;
      return int(std::min<double>(FINEST, std::ceil((d1 * h + d2 * h * h / 2) / room)));
    };
    return std::max(rise(peak(c[2]), peak(c[3]), slew), rise(peak(c[3]), peak(c[4]), accel));
  };
  int before = 1;
  for (int i = 0; i <= n; i++) {
    Vec2 c[5];
    if (!within(at(i), c, !loose))
      return false;
    if (loose)
      continue;
    const int finer = std::max(before, steps(c));
    before = steps(c);
    for (int k = 1; i > 0 && k < finer; k++) {
      const double t = at(i - 1) + h * k / finer;
      Vec2 between[5];
      if (t > t0 && t < land && !within(t, between, false))
        return false;
    }
  }
  if (loose || (use[1] <= config_.slew_margin * l.slew() && use[2] <= config_.accel_margin * l.accel() &&
                use[4] <= fitSnap()))
    return true;
  // What the joined paths use themselves, only when the blend needs it.
  double own[5] = {};
  for (const auto &[from, to] : joined) {
    Vec2 a[5], b[5];
    commandOf(from, a);
    commandOf(to, b);
    for (int j = 0; j < 5; j++)
      own[j] = std::max({own[j], peak(a[j]), peak(b[j])});
    if (config_.scan_turns)
      own[2] = std::max({own[2], fittedAccel(a), fittedAccel(b)});
  }
  const double slew = std::min(std::max(config_.slew_margin * l.slew(),
                                        std::min(own[1], config_.turn_margin * l.slew())) * hair,
                               cap * l.slew());
  const double accel = std::min(std::max(config_.accel_margin * l.accel(),
                                         std::min(own[2], config_.turn_margin * l.accel())) * hair,
                                cap * l.accel());
  return use[1] <= slew && use[2] <= accel && use[4] <= std::max(fitSnap(), own[4]);
}

template <class Fits> uint32_t Lane::shortest(uint32_t first, const Fits &fits,
                                              uint32_t longest) const {
  longest = std::min(longest, config_.max_transfer_us);
  first = std::min(first, longest);
  uint32_t T = first;
  while (!fits(T)) {
    if (T >= longest)
      return 0;
    T = std::min(2 * T, longest);
  }
  if (T == first)
    return T;
  uint32_t lo = T / 2, hi = T;
  bisect(hi, lo, fits, [](uint32_t, uint32_t hi) { return std::max<uint32_t>(100, hi / 50); });
  return hi;
}

uint32_t Lane::blendTime(const Reference &ref, uint64_t begin, size_t prev,
                         uint32_t longest) const {
  const Vec2 settled = series(prev, double(begin)).value() - reference(ref, double(begin));
  if (peak(settled) < 0.25 && !shaped(ref) && ref.target.kind != Target::Kind::Track &&
      peak(series(prev, double(begin)).derivative(1)) < 1e-6)
    return 0;
  const uint32_t first = std::max<uint32_t>(min_blend_us_, 4u * config_.fit.min_us);
  const uint32_t T =
      shortest(first, [&](uint32_t T) { return blendFits(ref, begin, prev, T); }, longest);
  return T ? T : config_.max_transfer_us;
}

uint32_t Lane::transferTime(const Reference &ref, uint64_t begin, Vec2 x, Vec2 v,
                            bool smooth, size_t prev, bool *blend) const {
  const Vec2 settled = x - reference(ref, double(begin));
  if (peak(settled) < 0.25 && peak(v - approachRate(ref, double(begin), 0)) < 1e-4)
    return 0;
  const uint32_t first = std::max<uint32_t>(2000, 8u * config_.fit.min_us);
  // `alone` judges the decay by itself; otherwise the whole path may also
  // use what the reference itself uses, up to the turn margin.
  for (bool alone : {false, true})
    if (const uint32_t T = shortest(first, [&](uint32_t T) {
          return decayFits(ref, begin, x, v, smooth, T, alone);
        }))
      return T;
  if (blend)
    if (const uint32_t T = shortest(first, [&](uint32_t T) {
          return blendFits(ref, begin, prev, T);
        })) {
      *blend = true;
      return T;
    }
  return config_.max_transfer_us;
}

void Lane::leaving(size_t prev, uint64_t at, Vec2 &x, Vec2 &v) const {
  if (at == tail_.t_us) {
    x = {double(tail_.p.x), double(tail_.p.y)};
    v = tail_.velocity();
    return;
  }
  struct {
    const Lane *lane;
    size_t before;
    Vec2 at(double t) const { return lane->value(before, t); }
  } path{this, prev};
  x = value(prev, double(at));
  v = detail::rate(path, double(at), -1);
}

void Lane::prime(size_t i) {
  Piece &p = pieces_[i];
  if (p.primed)
    return;
  if (model_) {
    if (p.ref.target.kind == Target::Kind::Code && p.smooth)
      p.ref.target.value = stopBlend(i - 1, p.begin_us);
    // A turn leaves the line it was found on: when the piece before no
    // longer draws that line there (a track sample moved it), it is found
    // again from the line drawn, or the transfer blends.
    if (p.swung) {
      const Series2 y = series(i - 1, double(p.begin_us));
      if (peak(y.value() - p.swung->from) > SWING_LINE_D ||
          peak(y.derivative(1) - p.swung->rate) * 1e3 > SWING_LINE_D)
        p.swung = swungOnto(p.ref, p.begin_us, p.transfer_us);
    }
    if (p.swung) {
      p.blend = false;
      p.primed = true;
      return;
    }
    p.blend = true;
    if (!p.sized)
      p.transfer_us = blendTime(p.ref, p.begin_us, i - 1);
    if (!inStep(pieces_[i - 1].ref, p.ref, p.begin_us))
      p.transfer_us = onRow(p.ref, p.begin_us, p.transfer_us);
    p.primed = true;
    return;
  }
  const double t = double(p.begin_us);
  Vec2 x, v;
  leaving(i - 1, p.begin_us, x, v);
  if (p.ref.target.kind == Target::Kind::Code && p.smooth)
    p.ref.target.value = stop(x, v, p.begin_us);
  p.blend = false;
  if (!p.sized)
    p.transfer_us = transferTime(p.ref, p.begin_us, x, v, p.smooth, i - 1, &p.blend);
  else if (p.transfer_us && !decayFits(p.ref, p.begin_us, x, v, p.smooth, p.transfer_us, false) &&
           !decayFits(p.ref, p.begin_us, x, v, p.smooth, p.transfer_us, true) &&
           blendFits(p.ref, p.begin_us, i - 1, p.transfer_us))
    p.blend = true;
  p.transfer_us = onRow(p.ref, p.begin_us, p.transfer_us);
  const double land = t + p.transfer_us;
  p.e0 = p.transfer_us ? x - approach(p.ref, t, land) : Vec2{};
  p.ev0 = p.transfer_us ? v - approachRate(p.ref, t, land) : Vec2{};
  p.progress = p.smooth ? Transfer{} : Transfer::of(p.transfer_us, config_.ramp_us);
  p.primed = true;
}

void Lane::primeUntil(double t) {
  for (size_t i = 1; i < pieces_.size() && double(pieces_[i].begin_us) <= t; i++)
    prime(i);
}

void Lane::unprimeFrom(uint64_t t) {
  for (size_t i = 1; i < pieces_.size(); i++)
    if (pieces_[i].begin_us >= t)
      pieces_[i].primed = false;
}

Vec2 Lane::at(double t) {
  if (model_) {
    Vec2 c[3];
    command(t, c);
    return c[0];
  }
  primeUntil(t);
  return value(active(t), t);
}

Vec2 Lane::rate(double t, double h) {
  struct {
    Lane *lane;
    Vec2 at(double t) const { return lane->at(t); }
  } path{this};
  return detail::rate(path, t, h);
}

uint64_t Lane::landing(double t) {
  primeUntil(t);
  const Piece &p = pieces_[active(t)];
  return p.begin_us + p.transfer_us;
}

std::complex<double> Lane::mode(int axis) const {
  if (!model_)
    return 0;
  const Mirror::Plant &p = config_.plant[axis];
  if (p.rigid())
    return 0;
  const double w = 2 * Mirror::PI * p.resonance_hz * 1e-6, zeta = 0.5 / p.q;
  return {-zeta * w, w * std::sqrt(std::max(0.0, 1 - zeta * zeta))};
}

double Lane::tolerance(double t) const {
  if (model_)
    return config_.tolerance.exposed_d;
  for (const Window &w : windows_)
    if (double(w.open_us) <= t && t < double(w.close_us))
      return config_.tolerance.exposed_d;
  const Piece &p = pieces_[active(t)];
  if (t < double(p.begin_us) + p.transfer_us)
    return config_.tolerance.blank_d;
  if (shaped(p.ref) &&
      p.ref.shape.blank(p.ref.local(t)))
    return config_.tolerance.blank_d;
  return config_.tolerance.exposed_d;
}

void Lane::schedule(Piece p) {
  p.begin_us = std::max(p.begin_us, earliest());
  p.primed = false;
  while (pieces_.size() > 1 && pieces_.back().begin_us >= p.begin_us)
    pieces_.pop_back();
  pieces_.push_back(p);
}

void Lane::insert(Piece p) {
  p.begin_us = std::max(p.begin_us, pieces_.front().begin_us);
  p.primed = false;
  auto it = pieces_.begin() + 1;
  while (it != pieces_.end() && it->begin_us <= p.begin_us)
    ++it;
  if (std::prev(it) != pieces_.begin() && std::prev(it)->begin_us == p.begin_us)
    *std::prev(it) = p;
  else
    pieces_.insert(it, p);
  unprimeFrom(p.begin_us);
}

Vec2 Lane::stopBlend(size_t prev, uint64_t at) const {
  // A blend of `T` onto a rest carries the path it leaves to the path's mean
  // under the blend's rate: on a line, half its rate times `T` on; on a
  // curve, toward the curve rather than along its tangent.
  const auto carried = [&](uint32_t T) {
    constexpr int N = 64;
    Vec2 sum;
    double s0 = 0;
    for (int k = 1; k <= N; k++) {
      const double s1 = blendStep(smooth_, double(k) / N);
      sum = sum + series(prev, double(at) + T * (k - 0.5) / N).value() * (s1 - s0);
      s0 = s1;
    }
    return sum;
  };
  const Vec2 standing{double(tail_.p.x), double(tail_.p.y)};
  Vec2 point = inRange(series(prev, double(at)).value(), standing);
  for (int i = 0; i < 2; i++) {
    const uint32_t T = blendTime({Target::code(point)}, at, prev);
    if (T >= config_.max_transfer_us)
      break;
    point = inRange(carried(T), standing);
  }
  return point;
}

Vec2 Lane::stop(Vec2 x, Vec2 v, uint64_t at) const {
  Vec2 point = inRange(x, x);
  for (int i = 0; i < 2; i++) {
    const uint32_t T = transferTime({Target::code(point)}, at, x, v, true);
    if (T >= config_.max_transfer_us)
      break;
    point = inRange(x + v * (T / 2.0), x);
  }
  return point;
}

Vec2 Lane::inRange(Vec2 p, Vec2 from) const {
  const double most = config_.limits.range_d - stopRoom();
  const double x = std::max(most, std::fabs(from.x)), y = std::max(most, std::fabs(from.y));
  return {std::clamp(p.x, -x, x), std::clamp(p.y, -y, y)};
}

void Lane::pin(Piece p) {
  p.begin_us = earliest();
  schedule(p);
  pieces_.back().pinned = true;
  prime(pieces_.size() - 1);
}

Fault Lane::follow(const Reference &ref, uint64_t at) {
  if (ref.shape.invalid())
    return Fault::Shape;
  Reference r = ref;
  if (model_ && !smoothGaps(r.shape))
    return Fault::Shape;
  if (leavesRange(r))
    return Fault::Range;
  const std::vector<Piece> before = pieces_;
  schedule(Piece::onto(at, r));
  // An ideal lane reaches the reference by a decay or a blend within the
  // caps, or not at all.
  if (!model_) {
    primeUntil(double(pieces_.back().begin_us));
    if (pieces_.back().transfer_us >= config_.max_transfer_us) {
      pieces_ = before;
      return Fault::Slew;
    }
  }
  return Fault::None;
}

Fault Lane::visit(const Reference &ref, uint64_t leave, uint64_t land) {
  if (ref.shape.invalid())
    return Fault::Shape;
  Reference r = ref;
  if (model_ && !smoothGaps(r.shape))
    return Fault::Shape;
  if (leavesRange(r))
    return Fault::Range;
  leave = std::max(leave, earliest());
  Piece p = Piece::landing(leave, r, uint32_t(land > leave ? land - leave : 0));
  if (model_ && p.transfer_us && r.local(double(land)) < 1) {
    primeUntil(double(leave));
    p.swung = swungOnto(r, leave, p.transfer_us);
  }
  schedule(p);
  return Fault::None;
}

Vec2 Lane::commanded(const Target &target, double t_us) const {
  const Reference centre{target};
  if (!model_)
    return reference(centre, t_us);
  Vec2 c[5];
  const Series2 y = referenceSeries(centre, t_us);
  commandOf(y, c);
  return c[0];
}

bool Lane::reachable(const Target &target, double t_us, double margin_d) const {
  const Vec2 command = commanded(target, t_us);
  return finite(command) && peak(command) <= config_.limits.range_d - margin_d;
}

Vec2 Lane::toEdge(Target &target) const {
  if (target.kind == Target::Kind::Track)
    return {};
  const Vec2 asked = commanded(target, 0);
  const double edge = config_.edge();
  if (!finite(asked) || peak(asked) <= edge)
    return {};
  const Vec2 flown{std::clamp(asked.x, -edge, edge), std::clamp(asked.y, -edge, edge)};
  target = Target::code(flown);
  return asked - flown;
}

Vec2 Lane::reach(const Track &track, const Shape &shape, double t_us) const {
  Vec2 out;
  if (shape.kind == Shape::Kind::None || shape.period() == 0)
    return out;
  const Target here = Target::direction(track.at(t_us), track.distance_mm);
  const Vec2 centre = commanded(here, t_us);
  const Vec2 drift = point(Target::tracked(track), {}, t_us + 1) - point(Target::tracked(track), {}, t_us);
  const Reference ref{here, shape, 0};
  const auto widen = [&](Vec2 p) {
    out = {std::max(out.x, std::fabs(p.x - centre.x)), std::max(out.y, std::fabs(p.y - centre.y))};
  };
  constexpr int SAMPLES = 64;
  const uint32_t P = shape.period();
  for (int k = 0; k < SAMPLES; k++) {
    const double t = double(P) * k / SAMPLES;
    if (!model_) {
      const Vec2 p = reference(ref, t), v = (reference(ref, t + 1) - reference(ref, t - 1)) / 2.0;
      widen(p);
      widen(brakeRest(p, v + drift));
      continue;
    }
    Vec2 c[5];
    const Series2 y = referenceSeries(ref, t);
    commandOf(y, c);
    widen(c[0]);
    widen(brakeRest(c[0], c[1] + drift));
  }
  if (model_ && shape.kind == Shape::Kind::Raster && shape.raster.blank_us + shape.raster.flyback_us > 0)
    widen(approach(ref, -runUp(ref, 0), 0));
  return out;
}

Fault Lane::reachable(const Reference &ref) const {
  const double t = ref.target.kind == Target::Kind::Track ? double(ref.target.track.t_ref_us)
                                                          : double(ref.phase_anchor_us);
  return reachable(ref.target, t) ? Fault::None : Fault::Range;
}

Fault Lane::coast(Track &track, const Shape &shape) const {
  // The command, not only the pose, stays a stop's room inside the range
  // through the brake, which leaves the fitted cubics' rounding and the
  // controller's brake from it room, and so does the shape drawn around it:
  // its reach where the track is sampled and where the whole coast would
  // end.
  const double room = stopRoom() + config_.tolerance.exposed_d;
  const double ends = double(track.t_ref_us) + track.max_age_us + track.brake_us;
  const Vec2 a = reach(track, shape, double(track.t_ref_us)), b = reach(track, shape, ends);
  const Vec2 shaped{std::max(a.x, b.x), std::max(a.y, b.y)};
  // The command and the controller's brake from it, moving.
  const auto braked = [&](const Track &t, double at, Vec2 (&out)[2]) {
    const Reference centre{Target::tracked(t)};
    if (!model_) {
      out[0] = reference(centre, at);
      out[1] = brakeRest(out[0], reference(centre, at + 1) - out[0]);
      return;
    }
    Vec2 c[5];
    const Series2 y = referenceSeries(centre, at);
    commandOf(y, c);
    out[0] = c[0];
    out[1] = brakeRest(c[0], c[1]);
  };
  const auto stops = [&](uint32_t age, Vec2 margin) {
    Track t = track;
    t.max_age_us = age;
    const double range = config_.limits.range_d;
    for (int i = 0; i <= 16; i++) {
      Vec2 d[2];
      braked(t, double(t.t_ref_us) + age + t.brake_us * i / 16.0, d);
      for (const Vec2 &p : d)
        if (std::fabs(p.x) > range - margin.x || std::fabs(p.y) > range - margin.y)
          return false;
    }
    return true;
  };
  const Vec2 roomy = shaped + Vec2{room, room};
  if (!reachable(Target::tracked(track), double(track.t_ref_us)) ||
      !stops(0, a + Vec2{room, room}))
    return Fault::Range;
  if (stops(track.max_age_us, roomy))
    return Fault::None;
  uint32_t lo = 0, hi = track.max_age_us;
  bisect(lo, hi, [&](uint32_t age) { return stops(age, roomy); }, [](uint32_t, uint32_t) { return 100u; });
  track.max_age_us = lo;
  return Fault::None;
}

// What drawable() depends on: the target and the shape, not the anchor;
// none for a track, which moves.
std::optional<std::vector<double>> drawnKey(const Reference &ref) {
  const Target &t = ref.target;
  // One that is not finite has no order among the keys.
  if (t.kind == Target::Kind::Track || !finite(t.value))
    return std::nullopt;
  std::vector<double> k{double(t.kind), t.value.x, t.value.y, t.distance_mm};
  ref.shape.appendKey(k);
  return k;
}

Fault Lane::drawable(const Reference &moving) const {
  // A shape on a track is drawn in the track's frame; the track's own
  // motion is the coast's (coast()).
  Reference ref = moving;
  ref.target = moving.target.framed();
  const std::optional<std::vector<double>> key = drawnKey(ref);
  if (key)
    if (const Fault *found = drawn_->find(*key))
      return *found;
  // A brake from the moving frame carries the track's own rate too.
  Vec2 drift;
  if (moving.target.kind == Target::Kind::Track) {
    const double t = double(moving.target.track.t_ref_us);
    drift = point(moving.target, {}, t + 1) - point(moving.target, {}, t);
  }
  const Fault f = drawableNow(ref, drift);
  if (key)
    drawn_->put(*key, 512) = f;
  return f;
}

Fault Lane::drawableNow(const Reference &ref, Vec2 drift) const {
  if (const Fault f = reachable(ref); f != Fault::None)
    return f;
  if (!shaped(ref))
    return Fault::None;
  const Limits &l = config_.limits;
  // The first cap passed; a pose or brake leaving the range comes before it.
  Fault first = Fault::None;
  const auto passed = [&](Fault f) {
    if (first == Fault::None)
      first = f;
    return f == Fault::Range;
  };
  // A raster is entered along its first row from before its start: that
  // run-up stays within the range too.
  if (model_ && ref.shape.kind == Shape::Kind::Raster &&
      ref.shape.raster.blank_us + ref.shape.raster.flyback_us > 0) {
    const double land = double(ref.phase_anchor_us);
    if (peak(approach(ref, land - runUp(ref, land), land)) > l.range_d)
      return Fault::Range;
  }
  if (!model_) {
    // The exposed path within the margins the fitted cubics leave, the
    // blanks within the turn margin.
    const uint32_t P = ref.shape.period();
    const double h = std::min(25.0, P / 512.0);
    const double t0 = double(ref.phase_anchor_us);
    const double T = config_.fit.min_us;
    for (double k = 0; k < P; k += h) {
      Vec2 y[5];
      for (int i = 0; i < 5; i++)
        y[i] = reference(ref, t0 + k + (i - 2) * h);
      const bool blank = ref.shape.blank(k);
      const double slew = (blank ? config_.turn_margin : config_.slew_margin) * l.slew();
      const double accel = (blank ? config_.turn_margin : config_.accel_margin) * l.accel();
      const Vec2 a = (y[3] - y[2] * 2.0 + y[1]) / (h * h);
      const Vec2 snap = (y[4] - y[3] * 4.0 + y[2] * 6.0 - y[1] * 4.0 + y[0]) / (h * h * h * h);
      if (peak(y[2]) > l.range_d ||
          peak(brakeRest(y[2], (y[3] - y[1]) / (2 * h) + drift)) > l.range_d)
        return Fault::Range;
      if (peak((y[3] - y[1]) / (2 * h) + drift) > slew)
        passed(Fault::Slew);
      // As fitted: shortest cubics miss the acceleration of a curve by its
      // fourth derivative and the rounding of their controls. A raster's
      // pieces are polynomials split at knots.
      const double fitted = ref.shape.kind == Shape::Kind::Ring
                                ? peak(a) + T * T / 12 * peak(snap) + 6 / (T * T)
                                : peak(a);
      if (fitted > accel)
        passed(Fault::Accel);
    }
    return first;
  }
  std::vector<double> key{double(ref.phase_anchor_us)};
  ref.shape.appendKey(key);
  ShapeSamples &samples = shapeSamples_->put(key, 15);
  // referenceSeries() at k into the period, the shape's own series kept.
  const auto series = [&](double k) {
    const double t = double(ref.phase_anchor_us) + k;
    if (Series2 swung; model_ && swingSeries(ref, t, swung))
      return swung;
    if (!shaped(ref))
      return pointSeries(ref.target, Series2{}, t);
    const auto [it, fresh] = samples.try_emplace(k);
    if (fresh)
      it->second = ref.shape.series(ref.local(t));
    return pointSeries(ref.target, it->second, t);
  };
  const auto at = [&](double k) {
    const Series2 y = series(k);
    Vec2 c[5];
    commandOf(y, c);
    if (peak(c[0]) > l.range_d || peak(brakeRest(c[0], c[1] + drift)) > l.range_d)
      return Fault::Range;
    if (peak(c[1] + drift) > config_.turn_margin * l.slew())
      return Fault::Slew;
    if (fittedAccel(c) > config_.turn_margin * l.accel())
      return Fault::Accel;
    return Fault::None;
  };
  const uint32_t P = ref.shape.period();
  const double step = std::max(5.0, P / 1024.0);
  for (double k = 0; k < P; k += step)
    if (passed(at(k)))
      return Fault::Range;
  if (ref.shape.kind != Shape::Kind::Raster)
    return first;
  // The gaps, however short against the period.
  const Raster &r = ref.shape.raster;
  for (const unsigned row : {0u, r.rows - 1u}) {
    const double gap = r.gap(row), from = r.gapStart(row);
    for (int i = 1; i < 64; i++)
      if (passed(at(from + gap * i / 64)))
        return Fault::Range;
  }
  return first;
}

Lane::Residual::Use Lane::use(double from_us, double to_us) const {
  Residual::Use peaks;
  for (const Emitted &g : history()) {
    const double T = g.segment.duration_us;
    if (double(g.t_us) + T <= from_us || double(g.t_us) >= to_us)
      continue;
    constexpr int SAMPLES = 8;
    for (int i = 0; i <= SAMPLES; i++) {
      const Sample q = evaluate(g.p0, g.segment, float(T * i / SAMPLES));
      peaks.range = std::max(peaks.range, peak(Vec2{q.x, q.y}));
      peaks.slew = std::max(peaks.slew, peak(Vec2{q.vx, q.vy}));
    }
    // A cubic's acceleration is linear: it peaks at an end.
    const Vec2 p[4] = {{double(g.p0.x), double(g.p0.y)},
                       {double(g.segment.p1x), double(g.segment.p1y)},
                       {double(g.segment.p2x), double(g.segment.p2y)},
                       {double(g.segment.p3x), double(g.segment.p3y)}};
    for (int i = 0; i < 2; i++)
      peaks.accel = std::max(peaks.accel, 6 * peak(p[i + 2] - p[i + 1] * 2.0 + p[i]) / (T * T));
  }
  const Limits &l = config_.limits;
  return {peaks.accel / l.accel(), peaks.slew / l.slew(), peaks.range / l.range_d};
}

Fault Lane::sweeps(const Reference &ref, std::vector<Shape::Sweep> &out, uint32_t lead_us,
                   double tolerance_d, uint32_t least_us, Residual *residual) const {
  out.clear();
  if (residual)
    *residual = {};
  const uint32_t P = ref.shape.period();
  if (ref.shape.kind == Shape::Kind::None)
    return Fault::None;
  const bool ring = ref.shape.kind == Shape::Kind::Ring;
  Reference r = ref;
  r.target = ref.target.framed();
  if (model_ && !ring)
    smoothGaps(r.shape);
  const std::vector<Shape::Sweep> rows =
      ring ? std::vector<Shape::Sweep>{{0, P}} : r.shape.sweeps();
  if (!shaped(r) || (!model_ && !judged_)) {
    out = rows;
    return Fault::None;
  }
  // The plants a sweep must suit, per axis.
  std::vector<std::array<Mirror::Plant, 2>> plants;
  const Mirror::Plant *base = model_ ? config_.plant : config_.nominal;
  plants.push_back({base[0], base[1]});
  if (model_)
    for (int corner = 0; corner < 4; corner++) {
      std::array<Mirror::Plant, 2> p{base[0], base[1]};
      bool spread = false;
      for (int a = 0; a < 2; a++) {
        const Mirror::Spread &w = config_.spread[a];
        if (w.resonance_lo > 0)
          p[a].resonance_hz = corner & 1 ? w.resonance_hi : w.resonance_lo;
        if (w.q_lo > 0)
          p[a].q = corner & 2 ? w.q_hi : w.q_lo;
        spread = spread || w.any();
      }
      if (spread)
        plants.push_back(p);
    }
  // Long enough for the slowest plant's ringing to fall below a
  // thousandth, in whole periods.
  double settle = 0;
  for (const auto &p : plants)
    for (const Mirror::Plant &a : p)
      settle = std::max(settle, Mirror::settleUs(a));
  const double tick = Protocol::Limits::TICK_US;
  // The command as this lane fits it, from rest on the reference: the
  // transfer, then the settling, before the period judged.
  Lane drawn(config_);
  const uint64_t t0 = r.phase_anchor_us;
  const Vec2 rest = reference(r, double(t0));
  drawn.reset({int16_t(std::lround(rest.x)), int16_t(std::lround(rest.y))}, t0, 0);
  if (const Fault f = drawn.follow(r, t0); f != Fault::None)
    return f;
  const double landed = double(drawn.landing(double(t0)));
  const double anchor0 = double(r.phase_anchor_us) + lead_us;
  // One period at whatever phase the mirror has settled by.
  // A scan is judged over one period at whatever phase the mirror has
  // settled by; a tour's over the first period from its anchor after it.
  const double first = config_.scan_turns
                           ? landed + settle + 2 * tick
                           : anchor0 + std::ceil((landed + settle + 2 * tick - anchor0) / P) * P;
  // On the tick grid the command is sampled on.
  const double lead = config_.scan_turns ? settle + 2 * tick : std::ceil((settle + 2 * tick) / P) * P;
  const double from = std::floor((first - lead) / tick) * tick;
  if (const Fault f = drawn.extend(uint64_t(first + P + 2 * tick)); f != Fault::None)
    return f;
  const int n = int(std::ceil((first + P + tick - from) / tick));
  std::vector<Vec2> command(size_t(n) + 1);
  {
    const auto &h = drawn.history();
    size_t i = 0;
    for (int k = 0; k <= n; k++) {
      const double t = std::floor((from + k * tick) / tick) * tick;
      while (i + 1 < h.size() && double(h[i + 1].t_us) <= t)
        i++;
      const Emitted &g = h[i];
      const double into = std::min(t - double(g.t_us), double(g.segment.duration_us));
      const Sample q = evaluate(g.p0, g.segment, float(into));
      command[size_t(k)] = {q.x, q.y};
    }
  }
  if (residual)
    residual->use = drawn.use(first, first + P);
  const double anchor = first;
  // Worst deviation from the row lines over the plants, per mirror time
  // of the last period.
  const auto line = [&](unsigned row, double phi) {
    if (ring)
      return point(r.target, r.shape.offset(phi), double(r.phase_anchor_us) + phi);
    const Shape::Sweep &w = rows[row];
    const double a = w.start_us, b = double(w.start_us) + w.length_us;
    const Vec2 oa = r.shape.offset(a), ob = r.shape.offset(b);
    const Vec2 o = oa + (ob - oa) * ((phi - a) / (b - a));
    return point(r.target, o, double(r.phase_anchor_us) + phi);
  };
  const Raster &q = r.shape.raster;
  // Past half its gap, a phase belongs to the next row; past half the back
  // gap, to the first row of the next period.
  const double wrap = ring ? P : q.gapStart(q.rows - 1u) + q.gap(q.rows - 1u) / 2.0;
  const auto rowOf = [&](double phi) {
    if (ring || phi > wrap)
      return 0u;
    const unsigned row = unsigned(std::min<double>(q.rows - 1, std::floor(phi / q.stride())));
    return row + 1u < q.rows && phi > q.gapStart(row) + q.blank_us / 2.0 ? row + 1u : row;
  };
  // The modelled plant is judged against the scan; every other plant the
  // record allows, against the modelled one, less its steady response to the
  // modelled path's rate and acceleration: a plant drawing the path a little
  // later or larger draws it true up to its calibration, while the ringing
  // the scan leaves in it remains.
  std::vector<std::pair<double, double>> worst;
  std::vector<Vec2> modelled, error;
  double inverse0[2][Mirror::MAX_ORDER + 1];
  for (int a = 0; a < 2; a++)
    Mirror::inverse(plants[0][a], inverse0[a]);
  for (size_t v = 0; v < plants.size(); v++) {
    Mirror::Forward f[2];
    double steady[2][3] = {};
    for (int a = 0; a < 2; a++) {
      if (!f[a].configure(Mirror::stepped(Mirror::inDrive(plants[v][a]), float(tick)), float(tick)))
        return Fault::None;
      double own[Mirror::MAX_ORDER + 1];
      Mirror::inverse(plants[v][a], own);
      for (int k = 1; k <= 2; k++)
        steady[a][k] = inverse0[a][k] - own[k];
    }
    f[0].reset(float(command[0].x));
    f[1].reset(float(command[0].y));
    size_t at = 0;
    for (int k = 0; k < n; k++) {
      const Vec2 y{f[0].step(float(command[size_t(k)].x)), f[1].step(float(command[size_t(k)].y))};
      const double m = from + (k + 1) * tick;
      if (m < anchor || m >= anchor + P)
        continue;
      if (!v) {
        const double phi = m - anchor0 - std::floor((m - anchor0) / P) * P;
        const Vec2 e = y - line(rowOf(phi), phi > wrap ? phi - P : phi);
        modelled.push_back(y);
        error.push_back(e);
        worst.push_back({phi, peak(e)});
        continue;
      }
      const size_t i = at++, j = std::min(i + 1, modelled.size() - 1), h = i ? i - 1 : 0;
      const Vec2 rate = (modelled[j] - modelled[h]) / (double(j - h) * tick);
      const Vec2 accel = j > i && i > h ? (modelled[j] - modelled[i] * 2.0 + modelled[h]) / (tick * tick) : Vec2{};
      const Vec2 expected = config_.scan_turns ? Vec2{steady[0][1] * rate.x + steady[0][2] * accel.x,
                                                      steady[1][1] * rate.y + steady[1][2] * accel.y}
                                                : Vec2{};
      worst[i].second = std::max(worst[i].second, peak(error[i] + (y - modelled[i]) - expected));
    }
  }
  std::rotate(worst.begin(), std::min_element(worst.begin(), worst.end()), worst.end());
  // The longest run within `tolerance` about each row's constant-speed part.
  const double ripple = model_ ? FIT_RIPPLE_D : FILTERED_RIPPLE_D;
  std::vector<std::pair<double, double>> best(rows.size());
  const auto hold = [&](double tolerance) {
    for (unsigned row = 0; row < rows.size(); row++) {
      const double mid = rows[row].start_us + rows[row].length_us / 2.0;
      best[row] = {mid, mid};
    }
    // Twice round the period, so a run across its start is whole.
    double runFrom = -1;
    unsigned runRow = 0;
    for (size_t i = 0; i < 2 * worst.size(); i++) {
      const auto &[phi0, dev] = worst[i % worst.size()];
      const double phi = phi0 + (i >= worst.size() ? double(P) : 0);
      const unsigned row = rowOf(phi0);
      const bool ok = dev <= tolerance - ripple;
      const bool last = i + 1 == 2 * worst.size();
      const bool ours = ok && runFrom >= 0 && row == runRow;
      if (runFrom >= 0 && (!ours || last)) {
        const double runTo = ours ? phi : phi - tick;
        auto &[bestFrom, bestTo] = best[runRow];
        if (runTo - runFrom > bestTo - bestFrom)
          bestFrom = runFrom, bestTo = runTo;
        runFrom = -1;
      }
      if (ok && runFrom < 0 && !last) {
        runFrom = phi;
        runRow = row;
      }
    }
  };
  const auto held = [&] {
    for (unsigned row = 0; row < rows.size(); row++) {
      const double length = rows[row].length_us;
      const double least = std::min(least_us ? double(least_us) : ring ? length : length / 2, length);
      if (best[row].second - best[row].first - 2 * tick < least)
        return false;
    }
    return true;
  };
  double tolerance = tolerance_d > 0      ? tolerance_d
                     : config_.scan_turns ? config_.tolerance.scan_d
                                          : config_.tolerance.sweep_d;
  hold(tolerance);
  if (!tolerance_d)
    while (!held() && tolerance < config_.limits.range_d)
      hold(tolerance *= 1.25);
  if (residual) {
    residual->tolerance_d = tolerance;
    for (const auto &[phi, dev] : worst)
      for (const auto &[from, to] : best)
        if ((phi >= from && phi <= to) || (phi + P >= from && phi + P <= to))
          residual->error_d = std::max(residual->error_d, dev);
    const Vec2 at = config_.model.angle(rest / D_PER_VOLT);
    for (const Vec2 e : {Vec2{residual->error_d, 0}, Vec2{0, residual->error_d}})
      residual->error_rad = std::max(residual->error_rad, peak(config_.model.angle((rest + e) / D_PER_VOLT) - at));
  }
  for (unsigned row = 0; row < rows.size(); row++) {
    auto [bestFrom, bestTo] = best[row];
    // Nearest the row: the first row's sweep may begin before the period.
    while (bestFrom - rows[row].start_us > P / 2.0) {
      bestFrom -= P;
      bestTo -= P;
    }
    // Sampled every tick: the run's ends are trusted a tick in.
    const bool whole = ring && bestTo - bestFrom + 2 * tick >= P;
    const double begin = std::ceil(bestFrom + (whole ? 0 : tick));
    const double length = std::min<double>(P, std::floor(bestTo - (whole ? 0 : tick)) - begin);
    if (ring && length + tick >= P)
      out.push_back({0, P});
    else
      out.push_back({int32_t(begin), uint32_t(std::max(0.0, length))});
  }
  return Fault::None;
}

Vec2 Lane::brakeRest(Vec2 p, Vec2 v) const {
  const LaneConfig::Brake &b = config_.brake;
  if (b.clamp_d <= config_.limits.range_d)
    return p;
  const double cap = config_.limits.slew();
  double out[2];
  const double pk[2] = {p.x, p.y}, vk[2] = {std::clamp(v.x, -cap, cap), std::clamp(v.y, -cap, cap)};
  for (int k = 0; k < 2; k++)
    out[k] = b.shaped ? pk[k] + vk[k] * b.run_us[k]
             : b.decel_d_per_us2 > 0 ? pk[k] + vk[k] * std::fabs(vk[k]) / (2 * b.decel_d_per_us2)
                                     : pk[k];
  return {out[0], out[1]};
}

Vec2 Lane::turnRest(Vec2 p, Vec2 v) const {
  const Limits &l = config_.limits;
  const auto axis = [&](double x, double u) {
    const double away = std::fabs(u);
    if (away == 0)
      return x;
    const double left = std::max(0.0, away - l.join());
    return x + std::copysign(left * left / (2 * l.accel()) + config_.turnRoom(), u);
  };
  return {axis(p.x, v.x), axis(p.y, v.y)};
}

bool Lane::brakesWithin(Point16 p0, const std::vector<Segment> &segments) const {
  const double range = config_.limits.range_d;
  const auto out = [&](double v, double from) {
    return std::fabs(v) > range && std::fabs(v) > std::fabs(from) + 1;
  };
  Point16 from = p0;
  for (const Segment &g : segments) {
    for (int k = 0; k <= 4; k++) {
      const Sample q = evaluate(from, g, float(g.duration_us) * float(k) / 4);
      const Vec2 rest = brakeRest({q.x, q.y}, {q.vx, q.vy});
      if (out(q.x, p0.x) || out(q.y, p0.y) || out(rest.x, q.x) || out(rest.y, q.y))
        return false;
    }
    from = g.p3();
  }
  return true;
}

void Lane::isolate() {
  drawn_ = std::make_shared<Drawn>(*drawn_);
  shapeSamples_ = std::make_shared<Samples>(*shapeSamples_);
  transfers_ = std::make_shared<Transfers>(*transfers_);
  swings_.forEach([](std::shared_ptr<Swing> &swing) { swing = std::make_shared<Swing>(*swing); });
}

void Lane::adopt(const Lane &copy) {
  drawn_->merge(*copy.drawn_);
  transfers_->merge(*copy.transfers_);
  swings_.merge(copy.swings_);
}

uint64_t Lane::primedFrom(uint64_t at) {
  at = std::max(at, earliest());
  primeUntil(double(at));
  return at;
}

void Lane::hold(uint64_t at) {
  at = std::max(at, tail_.t_us);
  const double t = double(at);
  schedule(Piece::stopping(at, this->at(t)));
}

std::optional<uint64_t> Lane::retrack(const Track &measured, uint64_t at) {
  at = primedFrom(at);
  const auto follows = [&](const Piece &p) {
    return p.ref.target.kind == Target::Kind::Track && p.ref.target.track.id == measured.id;
  };
  // It moves the first visit the lane can still land in, and those after it.
  const std::vector<Piece> kept = pieces_;
  for (;;) {
    bool moved = relanded(measured, at);
    if (!moved)
      at = behindWindow(at);
    const size_t i = active(double(at));
    for (size_t j = pieces_[i].begin_us == at ? i : i + 1; j < pieces_.size(); j++)
      if (follows(pieces_[j])) {
        pieces_[j].ref.target.track = measured;
        moved = true;
      }
    if (pieces_[i].begin_us < at && i + 1 == pieces_.size() && follows(pieces_[i])) {
      Piece now = Piece::onto(at, pieces_[i].ref);
      now.ref.target.track = measured;
      insert(now);
      moved = true;
    }
    if (!moved)
      return {};
    unprimeFrom(at);
    const std::optional<uint64_t> late = missedVisit(at, measured.id);
    if (!late)
      return at;
    pieces_ = kept;
    holds_++;
    at = *late;
  }
}

bool Lane::relanded(const Track &measured, uint64_t at) {
  const Piece p = pieces_[active(double(at))];
  const uint64_t land = p.begin_us + p.transfer_us;
  if (!model_ || !p.sized || p.begin_us == at || land <= at ||
      p.ref.target.kind != Target::Kind::Track || p.ref.target.track.id != measured.id)
    return false;
  for (const Window &w : windows_)
    if (w.contains(at))
      return false;
  Piece now = Piece::landing(at, p.ref, uint32_t(land - at));
  now.sized = true;
  now.ref.target.track = measured;
  if (!transferFits(now.ref, at, now.transfer_us))
    return false;
  insert(now);
  return true;
}

std::optional<uint64_t> Lane::missedVisit(uint64_t from, uint32_t track) {
  if (!model_)
    return {};
  for (size_t j = 1; j < pieces_.size(); j++) {
    const Piece p = pieces_[j];
    if (p.begin_us < from || !p.sized || transferFits(p.ref, p.begin_us, p.transfer_us))
      continue;
    const auto w = std::find_if(windows_.begin(), windows_.end(),
                                [&](const Window &w) { return w.close_us > p.begin_us; });
    if (w == windows_.end())
      continue;
    // The whole gap, or on the track that moved, the first eighth of the
    // window it can land by.
    uint64_t land = std::max(w->open_us, p.begin_us + p.transfer_us);
    const uint64_t last = p.ref.target.kind == Target::Kind::Track && p.ref.target.track.id == track
                              ? w->close_us - 1
                              : w->open_us;
    while (land <= last && !transferFits(p.ref, p.begin_us, uint32_t(land - p.begin_us)))
      land += (w->close_us - w->open_us) / 8 + 1;
    if (land > last)
      return w->close_us;
    pieces_[j].transfer_us = uint32_t(land - p.begin_us);
    unprimeFrom(p.begin_us);
  }
  return {};
}

uint64_t Lane::behindWindow(uint64_t at) const {
  const size_t i = active(double(at));
  const Piece &p = pieces_[i];
  if (p.begin_us == at)
    return at;
  // A visit's piece flies to its one window; any other piece runs on through
  // windows opening whenever they were asked for.
  const uint64_t committed = !p.sized                  ? at + 1
                             : i + 1 < pieces_.size() ? pieces_[i + 1].begin_us
                                                      : UINT64_MAX;
  for (const Window &w : windows_)
    if (w.close_us > at && w.open_us < committed)
      return w.close_us;
  return at;
}

void Lane::expose(Window w) {
  auto it = windows_.begin();
  while (it != windows_.end() && it->open_us <= w.open_us)
    ++it;
  windows_.insert(it, w);
}

void Lane::unexpose(uint64_t from) {
  while (!windows_.empty() && windows_.back().open_us >= from)
    windows_.pop_back();
}

void Lane::unplan(uint64_t after) {
  while (pieces_.size() > 1 && pieces_.back().begin_us > after)
    pieces_.pop_back();
}

uint32_t Lane::transferBelow(const Reference &ref, uint64_t at, uint32_t below) {
  at = primedFrom(at);
  if (model_ && below > 1) {
    Reference r = ref;
    smoothGaps(r.shape);
    if (!swungOnto(r, at, 0)) {
      const size_t prev = preceding(double(at));
      if (!blendFits(r, at, prev, below - 1))
        return 0;
      const uint32_t T = blendTime(r, at, prev, below - 1);
      return T < below ? T : 0;
    }
  }
  const uint32_t T = transferTo(ref, at);
  return T < below ? T : 0;
}

bool Lane::transferFits(const Reference &ref, uint64_t at, uint32_t T) {
  if (!model_ || !T)
    return true;
  at = primedFrom(at);
  Reference r = ref;
  smoothGaps(r.shape);
  if (r.local(double(at) + T) < 1 && swungOnto(r, at, T))
    return true;
  return blendFits(r, at, preceding(double(at)), T);
}

uint32_t Lane::transferTo(const Reference &ref, uint64_t at, bool row) {
  at = primedFrom(at);
  const double t = double(at);
  if (model_) {
    Reference r = ref;
    smoothGaps(r.shape);
    if (!row)
      if (const auto swung = swungOnto(r, at, 0))
        return swung->duration_us;
    const uint32_t T = blendTime(r, at, preceding(t));
    return row ? onRow(r, at, T) : T;
  }
  bool blend = false;
  Vec2 x, v;
  leaving(preceding(t), at, x, v);
  const uint32_t T = transferTime(ref, at, x, v, false, preceding(t), &blend);
  return row ? onRow(ref, at, T) : T;
}

const Reference &Lane::following(uint64_t at) {
  primeUntil(double(at));
  return pieces_[preceding(double(at))].ref;
}

uint64_t Lane::onLine(uint64_t at) {
  at = primedFrom(at);
  const Piece &p = pieces_[preceding(double(at))];
  at = std::max(at, p.begin_us + p.transfer_us);
  if (!rastered(p.ref))
    return at;
  const double local = p.ref.local(double(at));
  return at + uint64_t(std::ceil(p.ref.shape.rowStart(local) - local));
}

uint64_t Lane::landed(uint64_t at) {
  at = primedFrom(at);
  const Piece &p = pieces_[preceding(double(at))];
  const uint64_t land = p.begin_us + p.transfer_us;
  const bool settling = approaching(p.ref, double(at), double(land)) || (p.blend && !shaped(p.ref));
  if (!model_)
    return at;
  if (settling)
    return std::max(at, land);
  if (!rastered(p.ref))
    return at;
  const double local = p.ref.local(double(at));
  return at + uint64_t(std::ceil(p.ref.shape.rowStart(local, rowEndRoom()) - local));
}

uint32_t Lane::onRow(const Reference &ref, uint64_t begin, uint32_t transfer) const {
  if (!transfer || !shaped(ref))
    return transfer;
  const double land = double(begin) + transfer;
  const double local = ref.local(land);
  return transfer + uint32_t(std::ceil(ref.shape.rowStart(local, rowEndRoom()) - local));
}

void Lane::turnUse(const Reference &ref, const Shape &shape, const TurnLimits &l,
                   double &slew, double &accel) const {
  const Raster &r = shape.raster;
  const double t = double(ref.phase_anchor_us);
  const auto at = [&](double tau) { return point(ref.target, shape.offset(tau), t); };
  slew = accel = 0;
  for (unsigned row = 0; row < r.rows; row++) {
    const Turn &turn = r.turnAfter(row);
    if (!turn.active())
      continue;
    const double from = r.gapStart(row);
    const double ramp = turn.ramp_us, coast = turn.coast_us;
    const double segment = turn.parabola ? 2 * ramp : ramp;
    const double S = l.slew_d_per_us - l.slew_rounding_d / turn.shortest();
    const double A = l.accel_d_per_us2 - l.accel_rounding_d / (segment * segment);
    const double boundaries[] = {0, ramp, ramp + coast, 2 * ramp + coast};
    Vec2 a = at(from), b = at(from + 1);
    for (uint32_t k = 2; k <= turn.duration(); k++) {
      const Vec2 c = at(from + k);
      slew = std::max(slew, peak(c - b) / S);
      bool corner = false;
      for (double edge : boundaries)
        corner |= std::fabs(k - 1 - edge) < 1.5;
      if (!corner)
        accel = std::max(accel, peak(c - b * 2.0 + a) / A);
      a = b, b = c;
    }
  }
}

// How far the turns' ringing tolerance is raised before the shape shrinks:
// past it a turn is the bang-bang arc at the caps.
constexpr double LOOSEST = 4096;
// A shape that has to shrink stays this part of the largest size: at its very
// edge only turns that ring many times more draw.
constexpr double EDGE_ROOM = 0.98;
// A shape smaller than this part of the asked one is none.
constexpr double SMALLEST = 1e-6;

Fault Lane::closest(Reference &ref, std::optional<uint32_t> period_us) const {
  const bool raster = period_us && ref.shape.kind == Shape::Kind::Raster;
  Reference framed = ref;
  framed.target = ref.target.framed();
  if (!shapeReachable(framed))
    return Fault::Range;
  // The shape `part` of its size, its turns' tolerance raised `loosening` times.
  const auto draws = [&](double part, double loosening, Reference &out) {
    LaneConfig c = config_;
    c.loosening *= loosening;
    out = ref;
    out.shape.scale(part);
    const Lane lane(c);
    return raster ? lane.turned(out, *period_us) : lane.drawable(out) == Fault::None;
  };
  Reference out;
  if (draws(1, 1, out)) {
    ref = out;
    return Fault::None;
  }
  const auto keeps = [&](double part, double loosening) {
    Reference trial;
    if (!draws(part, loosening, trial))
      return false;
    out = trial;
    return true;
  };
  // Between a value that fits and one that does not, to within `resolution`
  // of their ratio.
  const auto between = [](double fits, double fails, double resolution, const auto &fit) {
    while (std::fabs(std::log(fits / fails)) > resolution) {
      const double mid = std::sqrt(fits * fails);
      (fit(mid) ? fits : fails) = mid;
    }
    return fits;
  };
  // The largest size turns at the caps draw, then the closest turns there. A
  // looser tolerance may turn sooner and draw where a closer one does not, and
  // the other way round, so the closest is found from below.
  const double loosest = raster && model_ ? LOOSEST : 1;
  double part = 1;
  while (!keeps(part, loosest))
    if ((part /= 2) < SMALLEST)
      return Fault::Range;
  if (part < 1)
    part = EDGE_ROOM * between(part, 2 * part, 0.01, [&](double k) { return keeps(k, loosest); });
  double loosening = part < 1 ? 1 : 2;
  while (loosening < loosest && !keeps(part, loosening))
    loosening *= 2;
  if (loosening > 1 && loosening < loosest)
    between(loosening, loosening / 2, 0.1, [&](double l) { return keeps(part, l); });
  ref = out;
  return Fault::None;
}

bool Lane::shapeReachable(const Reference &ref) const {
  if (reachable(ref) != Fault::None)
    return false;
  if (!shaped(ref))
    return true;
  constexpr int SAMPLES = 64;
  const double t = double(ref.phase_anchor_us), P = ref.shape.period();
  const auto within = [&](Vec2 offset) {
    return peak(point(ref.target, offset, t)) <= config_.limits.range_d;
  };
  for (int k = 0; k < SAMPLES; k++)
    if (!ref.shape.blank(P * k / SAMPLES) && !within(ref.shape.offset(P * k / SAMPLES)))
      return false;
  for (const Shape::Sweep &w : ref.shape.sweeps())
    if (!within(ref.shape.offset(w.start_us)) || !within(ref.shape.offset(w.start_us + double(w.length_us) - 1)))
      return false;
  return true;
}

bool Lane::turned(Reference &ref, uint32_t period_us) const {
  if (ref.target.kind == Target::Kind::Track) {
    // Commanded turns are built for a still target: a moving one blends,
    // within margins that leave the track's own motion room.
    LaneConfig c = config_;
    c.slew_margin *= TRACK_HEADROOM;
    c.accel_margin *= TRACK_HEADROOM;
    c.turn_margin *= TRACK_HEADROOM;
    const Lane framing(c);
    // The track may carry the shape anywhere in the range: its turns are
    // found again where the ones found so far draw too fast.
    std::vector<Target> frames;
    constexpr int GRID = 5;
    for (int i = 0; i < GRID; i++)
      for (int j = 0; j < GRID; j++) {
        const Vec2 d{config_.limits.range_d * (2.0 * i / (GRID - 1) - 1),
                     config_.limits.range_d * (2.0 * j / (GRID - 1) - 1)};
        frames.push_back(Target::angle(config_.model.angle(dToVolts(d * 0.9))));
      }
    Reference framed = ref;
    framed.target = ref.target.framed();
    for (int attempt = 0; attempt < 4; attempt++) {
      Reference trial = framed;
      if (!(model_ ? framing.fastestBlend(trial, period_us, false) : framing.turned(trial, period_us)))
        return attempt > 0;
      ref.shape = trial.shape;
      const auto tooFast = std::find_if(frames.begin(), frames.end(), [&](const Target &g) {
        const Fault d = framing.drawable({g, ref.shape, ref.phase_anchor_us});
        return d == Fault::Slew || d == Fault::Accel;
      });
      if (tooFast == frames.end())
        return true;
      framed.target = *tooFast;
      frames.erase(tooFast);
    }
    return true;
  }
  // Commanded turns where they fit, blends of the mirror path otherwise.
  if (model_)
    return fastestBlend(ref, period_us, true) ||
           (config_.loosening <= 1 && fastestBlend(ref, period_us, false));
  const Raster &r = ref.shape.raster;
  const double t = double(ref.phase_anchor_us), h = 1e-6;
  const double reach = 1.5 * r.amp_x_rad, rise = r.amp_y_rad;
  TurnLimits l{};
  for (int i = 0; i <= 8; i++)
    for (int j = 0; j <= 4; j++) {
      const Vec2 u{reach * (i / 4.0 - 1), rise * (j / 2.0 - 1)};
      const auto d = [&](Vec2 du) { return point(ref.target, rotated(u + du, r.axis_rad), t); };
      const Vec2 dx = (d({h, 0}) - d({-h, 0})) / (2 * h);
      const Vec2 dy = (d({0, h}) - d({0, -h})) / (2 * h);
      l.gain[0][0] = std::max(l.gain[0][0], std::fabs(dx.x));
      l.gain[1][0] = std::max(l.gain[1][0], std::fabs(dx.y));
      l.gain[0][1] = std::max(l.gain[0][1], std::fabs(dy.x));
      l.gain[1][1] = std::max(l.gain[1][1], std::fabs(dy.y));
    }
  const Limits &caps = config_.limits;
  l.min_phase_us = config_.fit.min_us;
  TurnLimits check = l;
  check.slew_d_per_us = config_.turn_margin * caps.slew();
  check.accel_d_per_us2 = config_.turn_margin * caps.accel();
  double slewScale = 1, accelScale = 1;
  bool found = false;
  uint64_t bestBlank = UINT64_MAX;
  Shape best;
  for (int attempt = 0; attempt < 8; attempt++) {
    l.slew_d_per_us = slewScale * check.slew_d_per_us;
    l.accel_d_per_us2 = accelScale * check.accel_d_per_us2;
    Raster out = r;
    if (!fastestTurns(out, l, period_us)) {
      if (attempt == 0)
        return false;
      slewScale = std::min(slewScale, 1.0);
      accelScale = std::min(accelScale, 1.0) * 0.98;
      continue;
    }
    const Shape candidate = Shape::grid(out);
    double slew = 0, accel = 0;
    turnUse(ref, candidate, check, slew, accel);
    const uint64_t blank = uint64_t(out.rows) * out.blank_us + out.flyback_us;
    if (slew <= 1 && accel <= 1 && blank < bestBlank) {
      best = candidate;
      bestBlank = blank;
      found = true;
    }
    if (slew <= 1 && accel <= 1 && std::max(slew, accel) > 0.99)
      break;
    const auto step = [](double use) {
      return use > 1 ? 1 / (use * 1.002) : std::min(1.25, 1 / std::max(use, 0.8) / 1.002);
    };
    slewScale *= step(slew);
    accelScale *= step(accel);
  }
  if (!found)
    return false;
  ref.shape = best;
  return true;
}

double Lane::gapRoom(const Reference &ref, const Raster &r, unsigned row) const {
  const Limits &l = config_.limits;
  Reference probe = ref;
  probe.shape = Shape::grid(r);
  const double gap = r.gap(row);
  const double from = double(ref.phase_anchor_us) + r.gapStart(row);
  // Just inside both ends too: the command's acceleration is one-sided there.
  constexpr double INSIDE = 1e-3;
  const int samples = std::clamp(int(gap / 40), 24, 160);
  double room = 1;
  for (int i = 0; i <= samples; i++) {
    const double u = std::min(std::max(double(i) / samples, INSIDE / gap), 1 - INSIDE / gap);
    const Series2 y = referenceSeries(probe, from + gap * u);
    Vec2 c[5];
    commandOf(y, c);
    room = std::min({room, 1 - peak(c[0]) / l.range_d,
                     1 - peak(c[1]) / (config_.slew_margin * l.slew()),
                     1 - fittedAccel(c) / (config_.accel_margin * l.accel()),
                     1 - peak(c[4]) / fitSnap()});
  }
  return room;
}

bool Lane::turnFor(const Reference &ref, Raster &r, bool back, uint32_t duration) const {
  constexpr double SPLITS[] = {0.5, 0.42, 0.34, 0.27, 0.2, 0.14, 0.09};
  const unsigned rows = r.rows;
  const unsigned probes[] = {0, rows / 2, rows >= 2 ? rows - 2 : 0};
  double best = -1;
  Turn chosen;
  for (const double split : SPLITS) {
    const uint32_t ramp = std::max<uint32_t>(1, uint32_t(std::lround(duration * split)));
    if (2 * ramp > duration)
      continue;
    const Turn turn = Turn::smoothed(ramp, duration - 2 * ramp, smooth_);
    Raster probe = r;
    double room = 1;
    if (back) {
      probe.back = turn;
      probe.flyback_us = duration - probe.blank_us;
      room = gapRoom(ref, probe, rows - 1);
    } else {
      probe.turn = turn;
      probe.blank_us = duration;
      probe.flyback_us = 0;
      probe.back = Turn::smoothed(duration / 2, 0, smooth_);
      for (const unsigned row : probes)
        if (row + 1 < rows)
          room = std::min(room, gapRoom(ref, probe, row));
    }
    if (room > best) {
      best = room;
      chosen = turn;
    }
  }
  if (best < 0)
    return false;
  if (back) {
    r.back = chosen;
    r.flyback_us = duration - r.blank_us;
  } else {
    r.turn = chosen;
    r.blank_us = duration;
  }
  return true;
}

bool Lane::smoothGaps(Shape &shape) const {
  if (shape.kind != Shape::Kind::Raster)
    return true;
  Raster &r = shape.raster;
  const uint32_t back = r.blank_us + r.flyback_us;
  if ((r.rows > 1 && r.blank_us < 2) || back < 2)
    return false;
  if (r.rows > 1 && !r.turn.smooth && !r.turn.commanded)
    r.turn = Turn::smoothed(r.blank_us / 2, r.blank_us - r.blank_us / 2 * 2, smooth_);
  if (!r.back.smooth && !r.back.commanded)
    r.back = Turn::smoothed(back / 2, back - back / 2 * 2, smooth_);
  return true;
}

bool Lane::fastestBlend(Reference &ref, uint32_t period_us, bool swung) const {
  const Raster base = ref.shape.raster;
  const unsigned rows = base.rows;
  // Rows a fixed time apart: a turn is what its row leaves of it.
  const uint32_t pitch = period_us && rows > 1 ? base.pitch_us : 0;
  // Shortest duration from 2 µs on that fits, searched outward from `from`.
  const auto least = [](uint32_t from, const auto &fits) -> uint32_t {
    uint32_t hi = std::max<uint32_t>(from, 2);
    if (fits(hi))
      while (hi > 2 && fits(hi / 2))
        hi /= 2;
    else
      do {
        if (hi >= (1u << 21))
          return 0;
        hi *= 2;
      } while (!fits(hi));
    uint32_t lo = hi / 2;
    bisect(hi, lo, fits, [](uint32_t, uint32_t hi) { return std::max<uint32_t>(1, hi / 2000); });
    return hi;
  };
  // Shortest turns for rows of `row_us`, the back gap lasting at least
  // `back_us`; false when none.
  std::map<int, uint32_t> settled[2];
  const auto turns = [&](uint32_t row_us, uint32_t back_us, Raster &out) {
    Raster r = base;
    r.row_us = row_us;
    r.blank_us = 0;
    r.turn = {};
    if (swung) {
      r.blank_us = rows > 1 ? 1 : 0;
      r.flyback_us = 1;
      r.back = {};
      if (rows > 1 && !swingFor(ref, r, false, 0, &settled[0]))
        return false;
      if (!swingFor(ref, r, true, std::max(back_us, r.blank_us + 1), &settled[1]))
        return false;
      out = r;
      return true;
    }
    if (rows > 1) {
      const uint32_t inner = least(512, [&](uint32_t d) {
        Raster probe = r;
        return turnFor(ref, probe, false, d);
      });
      if (!inner || !turnFor(ref, r, false, inner))
        return false;
    }
    const uint32_t floor = std::max(back_us, r.blank_us);
    const uint32_t back = least(std::max<uint32_t>(floor, 512), [&](uint32_t d) {
      Raster probe = r;
      return d >= floor && turnFor(ref, probe, true, d);
    });
    if (!back || !turnFor(ref, r, true, back))
      return false;
    out = r;
    return true;
  };
  const auto length = [&](const Raster &r) {
    return uint64_t(rows) * r.row_us + uint64_t(rows) * r.blank_us + r.flyback_us;
  };
  Raster out;
  if (!period_us) {
    if (!turns(base.row_us, 0, out))
      return false;
  } else {
    const auto fits = [&](uint32_t row, uint64_t &used) {
      Raster probe;
      if (!turns(row, 0, probe))
        return false;
      used = length(probe);
      if (pitch) {
        const int64_t turn = int64_t(row) + probe.blank_us - pitch;
        const int64_t back = int64_t(row) + probe.blank_us + probe.flyback_us +
                             int64_t(rows - 1) * pitch - period_us;
        used = uint64_t(period_us + std::max(turn * int64_t(rows), back));
      }
      return used <= period_us;
    };
    // Turns lengthen as the rows shorten: the first estimate is the longest
    // the rows can be. Shorter rows shorten the period until their turns
    // lengthen more than the rows shorten.
    const uint32_t longest = pitch ? std::min(pitch, period_us / rows) : period_us / rows;
    uint32_t row_us = longest, over = 0;
    uint64_t used = 0, shortest = UINT64_MAX;
    while (!fits(row_us, used)) {
      if (!used || used > shortest + shortest / 50 || row_us < 16)
        return false;
      shortest = std::min(shortest, used);
      over = row_us;
      const uint64_t turning = used - uint64_t(rows) * row_us;
      const uint32_t estimate = turning < period_us ? uint32_t((period_us - turning) / rows) : 0;
      row_us -= std::max<uint32_t>(row_us / 16, 1);
      if (over == longest && estimate)
        row_us = std::min(row_us, estimate);
      used = 0;
    }
    if (over)
      bisect(row_us, over, [&](uint32_t row) { return fits(row, used); },
             [](uint32_t lo, uint32_t) { return std::max<uint32_t>(1, lo / 2000); });
    // The flyback takes up what the rows and turns leave of the period;
    // rows shorten while a commanded flyback cannot settle within it.
    bool exact = false;
    for (int k = 0; k < 8 && !exact && row_us > 1; k++) {
      if (!turns(row_us, 0, out))
        return false;
      if (pitch) {
        if (row_us + out.blank_us < pitch &&
            (swung ? !swingFor(ref, out, false, pitch - row_us, &settled[0]) : !turnFor(ref, out, false, pitch - row_us)))
          return false;
        if (row_us + out.blank_us < pitch)
          return false;
        if (const uint32_t late = row_us + out.blank_us - pitch) {
          row_us -= std::min(row_us - 1, late);
          continue;
        }
      }
      if (const uint64_t over = length(out); over > period_us) {
        row_us -= std::min<uint32_t>(row_us - 1, uint32_t((over - period_us + rows - 1) / rows) + 1);
        continue;
      }
      if (length(out) == period_us)
        break;
      const uint32_t back = uint32_t(period_us - length(out) + out.blank_us + out.flyback_us);
      if (swung ? !swingFor(ref, out, true, back, &settled[1]) : !turnFor(ref, out, true, back))
        return false;
      const uint64_t total = length(out);
      exact = total == period_us;
      if (total < period_us)
        return false;
      if (!exact)
        row_us -= std::min<uint32_t>(row_us - 1, uint32_t((total - period_us + rows - 1) / rows) + 1);
    }
    if (length(out) != period_us)
      return false;
  }
  const Reference result{ref.target, Shape::grid(out), ref.phase_anchor_us};
  // Loosened turns are flown as near as the caps allow, whatever drawing them
  // to the letter would take.
  if (const Fault f = drawable(result); config_.loosening > 1 ? f == Fault::Range : f != Fault::None)
    return false;
  ref.shape = result.shape;
  return true;
}

// Without a record's range: this fraction of the resonance either way, and Q
// halved or doubled.
constexpr double GENEROUS_F0 = 0.05, GENEROUS_Q = 2;

std::vector<std::array<Mirror::Plant, 2>> Lane::corners() const {
  std::vector<std::array<Mirror::Plant, 2>> out;
  for (int corner = 0; corner < 4; corner++) {
    std::array<Mirror::Plant, 2> p{Mirror::inDrive(config_.plant[0]), Mirror::inDrive(config_.plant[1])};
    for (int a = 0; a < 2; a++) {
      Mirror::Plant &m = p[a];
      if (m.rigid())
        continue;
      const Mirror::Spread &w = config_.spread[a];
      const bool hi = corner & 1, sharp = corner & 2;
      m.resonance_hz = w.resonance_lo > 0 ? (hi ? w.resonance_hi : w.resonance_lo)
                                          : m.resonance_hz * float(hi ? 1 + GENEROUS_F0 : 1 - GENEROUS_F0);
      m.q = w.q_lo > 0 ? (sharp ? w.q_hi : w.q_lo) : m.q * float(sharp ? GENEROUS_Q : 1 / GENEROUS_Q);
    }
    out.push_back(p);
  }
  return out;
}

void Lane::gapLines(const Reference &ref, const Raster &r, unsigned row, double t,
                    Swing::Ends (&out)[2], Vec2 *rowLine) const {
  const Shape shape = Shape::grid(r);
  const bool last = row + 1u == r.rows;
  const double gap = r.gap(row), end = r.gapStart(row);
  const Series2 a = shape.series(end), b = shape.series(last ? 0 : end + gap);
  const Vec2 o0 = a.value(), r0 = a.derivative(1), o1 = b.value(), r1 = b.derivative(1);
  if (rowLine) {
    rowLine[0] = o0;
    rowLine[1] = r0;
  }
  const Series2 from = pointSeries(ref.target, Series2::line(o0, r0), t);
  const Series2 to = pointSeries(ref.target, Series2::line(o1, r1), t + gap);
  Vec2 c[5], d[5];
  commandOf(from, c);
  commandOf(to, d);
  for (int axis = 0; axis < 2; axis++)
    out[axis] = {lineOf(c, axis), lineOf(d, axis)};
}

bool Lane::swingSeries(const Reference &ref, double t, Series2 &out) const {
  if (!stillRaster(ref))
    return false;
  const Raster &r = ref.shape.raster;
  const double phi = ref.local(t);
  const unsigned row = unsigned(std::min<double>(r.rows - 1, std::floor(phi / r.stride())));
  const double into = phi - r.gapStart(row);
  const bool last = row + 1u == r.rows;
  if (into < 0 || !r.turnAfter(row).commanded)
    return false;
  const double gap = r.gap(row);
  Swing::Line from[2], to[2];
  Vec2 line[2];
  const Swing &swing = gapSwing(ref, row, t - into, from, to, line);
  const Series2 next = ref.shape.series(last ? 0 : phi - into + gap);
  const Vec2 o1 = next.value(), r1 = next.derivative(1);
  const Series2 before = pointSeries(ref.target, Series2::line(line[0] + line[1] * into, line[1]), t);
  const Series2 after = pointSeries(ref.target, Series2::line(o1 + r1 * (into - gap), r1), t);
  out = swungThrough(swing, before, after, from, to, into, gap);
  return true;
}

Swing &Lane::gapSwing(const Reference &ref, unsigned row, double start, Swing::Line (&from)[2],
                      Swing::Line (&to)[2], Vec2 (&line)[2]) const {
  const Raster &r = ref.shape.raster;
  const Turn &turn = r.turnAfter(row);
  const double gap = r.gap(row);
  Swing::Ends ends[2];
  gapLines(ref, r, row, start, ends, line);
  for (int a = 0; a < 2; a++) {
    from[a] = ends[a].from;
    to[a] = {ends[a].to.value, ends[a].to.rate, gap};
  }
  std::vector<double> key{double(turn.ramp_us), double(turn.coast_us), double(turn.shaper.taps),
                          turn.shaper.length(), gap};
  for (const Swing::Ends &e : ends)
    for (double v : {e.from.value, e.from.rate, e.to.value, e.to.rate})
      key.push_back(std::round(v * 1e6) / 1e6);
  std::shared_ptr<Swing> &swing = swings_.put(key, 512);
  if (!swing)
    swing = std::make_shared<Swing>(swingAlong(ends, turn, gap, gap + 1));
  return *swing;
}

Series2 Lane::ringOf(const Swing &swing, const Swing::Line (&from)[2],
                     const Swing::Line (&to)[2], double into) const {
  Series2 out = lineMirror(from, into) - lineMirror(to, into);
  out.x = out.x + swing.mirror(0, into);
  out.y = out.y + swing.mirror(1, into);
  return out;
}

Series2 Lane::ringsLeft(size_t i, double since, double t) const {
  Series2 out;
  if (!model_ || t <= since)
    return out;
  const Piece &p = pieces_[i];
  const double begin = double(p.begin_us), land = begin + p.transfer_us;
  if (p.swung) {
    const Swung &s = *p.swung;
    const double end = s.run_up > 0 ? s.turn.duration() : land - begin;
    if (begin + end > since && begin + end <= t) {
      Swing::Line from[2];
      fromLines(s, from);
      out = out + ringOf(s.swing, from, s.onto, t - begin);
    }
  }
  const Reference &ref = p.ref;
  if (!stillRaster(ref))
    return out;
  const Raster &r = ref.shape.raster;
  const double P = ref.shape.period();
  const double anchor = double(ref.phase_anchor_us), lo = std::max(since, land);
  for (double base = anchor + (std::floor((lo - anchor) / P) - 1) * P; base <= t; base += P)
    for (unsigned row = 0; row < r.rows; row++) {
      const double gap = r.gap(row);
      const double start = base + r.gapStart(row), end = start + gap;
      if (!r.turnAfter(row).commanded || gap <= 0 || start < land || end <= lo ||
          end > t)
        continue;
      Swing::Line from[2], to[2];
      Vec2 line[2];
      Swing &swing = gapSwing(ref, row, start, from, to, line);
      swing.reach(t - start);
      out = out + ringOf(swing, from, to, t - start);
    }
  return out;
}

Series2 Lane::lineMirror(const Swing::Line (&lines)[2], double s) const {
  Series2 out;
  for (int a = 0; a < 2; a++) {
    const Swing::Line &l = lines[a];
    (a ? out.y : out.x) = Series::line(l(s) - inverse_[a][1] * l.rate, l.rate);
  }
  return out;
}

Series2 Lane::swungThrough(const Swing &swing, const Series2 &before, const Series2 &after,
                           const Swing::Line (&from)[2], const Swing::Line (&to)[2], double into,
                           double gap) const {
  // The swing carries the `from` line onto the `to` line; what the drawn
  // paths leave of those lines hands over from `before` to `after`.
  const Series w = blendStep(smooth_, Series::line(into / gap, 1 / gap));
  const Series2 left = before - lineMirror(from, into);
  const Series2 arrived = after - lineMirror(to, into);
  Series2 out = lineMirror(from, into) + left + (arrived - left) * w;
  out.x = out.x + swing.mirror(0, into);
  out.y = out.y + swing.mirror(1, into);
  return out;
}

bool Lane::swingFor(const Reference &ref, Raster &r, bool back, uint32_t floor,
                    std::map<int, uint32_t> *settled) const {
  const unsigned rows = r.rows;
  std::vector<unsigned> probes;
  if (back)
    probes = {rows - 1u};
  else
    for (unsigned row : {0u, rows / 2, rows >= 2 ? rows - 2 : 0u})
      if (row + 1 < rows && std::find(probes.begin(), probes.end(), row) == probes.end())
        probes.push_back(row);
  std::vector<Swing::Ends> ends;
  for (unsigned row : probes) {
    Swing::Ends e[2];
    gapLines(ref, r, row, double(ref.phase_anchor_us), e);
    ends.push_back(e[0]);
    ends.push_back(e[1]);
  }
  // Between a snake's rows the acceleration cap holds for the shaped command.
  Turn best = back ? r.back : r.turn;
  if (!swingOf(ends, floor, settled, best, false, !back && rows > 2,
               back && rows > 1 ? 0 : double(r.row_us)))
    return false;
  if (back) {
    r.back = best;
    r.flyback_us = best.duration() - r.blank_us;
  } else {
    r.turn = best;
    r.blank_us = best.duration();
  }
  return true;
}

Swing Lane::swingAlong(const Swing::Ends (&ends)[2], const Turn &turn, double gap,
                       double until) const {
  Swing swing;
  Swing::Arc arcs[2];
  Mirror::Plant nominal[2];
  const uint32_t length = 2 * turn.ramp_us + turn.coast_us;
  for (int a = 0; a < 2; a++) {
    const Swing::Line to{ends[a].to.value, ends[a].to.rate, gap};
    arcs[a] = Swing::arc(ends[a].from, to, turn.ramp_us, length - 2 * turn.ramp_us, turn.shaper);
    nominal[a] = Mirror::inDrive(config_.plant[a]);
    nominal[a].delay_us = 0;
  }
  swing.build(arcs, turn.shaper, nominal, until);
  return swing;
}

bool Lane::swingOf(const std::vector<Swing::Ends> &ends, uint32_t floor,
                   std::map<int, uint32_t> *settled, Turn &best, bool transfer,
                   bool shapedAccel, double row_us) const {
  const Limits &caps = config_.limits;
  const double T = config_.fit.min_us;
  const Swing::Limits l{(transfer ? config_.slew_margin : config_.turn_margin) * caps.slew() - 3 / T,
                        (transfer ? config_.accel_margin : config_.turn_margin) * caps.accel() -
                            9 / (T * T),
                        caps.range_d - (config_.tolerance.exposed_d + 2), T, shapedAccel,
                        double(caps.headroom_d)};
  std::vector<std::array<Mirror::Plant, 2>> plants = corners();
  // Its turns adding up, the record's own resonance may ring the most.
  if (config_.scan_turns)
    plants.push_back({Mirror::inDrive(config_.plant[0]), Mirror::inDrive(config_.plant[1])});
  // The shaper is tuned to the middle of the resonances the turning axes
  // may have, so its worst corner is the least detuned.
  bool turning[2] = {};
  for (size_t i = 0; i < ends.size(); i++) {
    const Swing::Ends &e = ends[i];
    turning[i % 2] |= std::fabs(e.to.value - e.from.value) > 0.5 || e.to.rate != e.from.rate;
  }
  if (!turning[0] && !turning[1])
    turning[0] = turning[1] = true;
  double lo = 0, hi = 0, q = 0;
  int tuned = 0;
  for (int a = 0; a < 2; a++) {
    if (!turning[a] || config_.plant[a].rigid())
      continue;
    for (const auto &corner : plants) {
      const double f = corner[size_t(a)].resonance_hz;
      lo = tuned ? std::min(lo, f) : f;
      hi = tuned ? std::max(hi, f) : f;
      tuned++;
    }
    q += config_.plant[a].q * double(plants.size());
  }
  const double hz = (lo + hi) / 2 * tuned;
  // The mirror rings no farther than the range either.
  double quiet = turnRinging(config_);
  for (const Swing::Ends &e : ends)
    quiet = std::min(quiet, caps.range_d - std::max(std::fabs(e.from.value), std::fabs(e.to.value)));
  // What a scan's repeated turn adds up to in the mode of `p`: each rings on
  // into the next, which is the opposite one where the rate reverses.
  const auto buildUp = [&](const Swing::Ends &e, const Mirror::Plant &p, double gap) {
    if (!config_.scan_turns || row_us <= 0)
      return 1.0;
    const double next = e.from.rate * e.to.rate < 0 ? -1 : 1;
    return 1 / std::abs(1.0 - next * Swing::decay(p, row_us + gap));
  };
  const auto ringing = [&](const Shaper &shaper, uint32_t length, uint32_t ramp, double gap) {
    double worst = 0;
    for (size_t i = 0; i < ends.size(); i++) {
      const Swing::Line to{ends[i].to.value, ends[i].to.rate, gap};
      const Swing::Arc arc = Swing::arc(ends[i].from, to, ramp, length - 2 * ramp, shaper);
      for (const auto &corner : plants)
        if (const Mirror::Plant &p = corner[i % 2]; !p.rigid())
          worst = std::max(worst, Swing::ringing(arc, p) * shaper.residual(p.resonance_hz, p.q) *
                                      buildUp(ends[i], p, gap));
    }
    return worst;
  };
  // Settling of the nominal mirror after the shaped command ends, from the
  // end of the base arc.
  const auto settling = [&](const Shaper &shaper, uint32_t length, uint32_t ramp, double gap) {
    const Swing::Ends pair[2] = {ends[0], ends[1]};
    Swing swing = swingAlong(pair, Turn::swung(ramp, length - 2 * ramp, shaper, 0), gap,
                             length + shaper.length());
    return uint32_t(std::ceil(swing.settled(turnSettled(config_)))) - length;
  };
  // The second-order shaper's insensitivity that leaves the least ringing
  // across the turning axes' corners.
  const auto worst = [&](const Shaper &shaper) {
    double r = 0;
    for (int a = 0; a < 2; a++)
      if (turning[a] && !config_.plant[a].rigid())
        for (const auto &corner : plants)
          r = std::max(r, shaper.residual(corner[size_t(a)].resonance_hz, corner[size_t(a)].q));
    return r;
  };
  double insensitivity = 0;
  if (tuned && config_.scan_turns)
    for (double v = 1e-4, least = worst(Shaper::of(2, hz / tuned, q / tuned)); v < 0.05; v += 1e-4)
      if (const double r = worst(Shaper::of(2, hz / tuned, q / tuned, v)); r < least)
        least = r, insensitivity = v;
  if (config_.scan_turns && best.commanded && floor >= best.duration()) {
    const uint32_t length = 2 * best.ramp_us + best.coast_us, settle = floor - length;
    if (Swing::fits(ends, best.shaper, l, length, best.ramp_us, settle - best.shaper.length()) &&
        ringing(best.shaper, length, best.ramp_us, floor) <= quiet &&
        settling(best.shaper, length, best.ramp_us, floor) <= settle) {
      best.settle_us = settle;
      return true;
    }
  }
  bool found = false;
  for (int order = 0; order < (tuned ? Shaper::MOST : 1); order++) {
    const Shaper shaper = tuned ? Shaper::of(order, hz / tuned, q / tuned, insensitivity) : Shaper{};
    // A longer shaper turns no sooner than the shortest turn found.
    if (found && shaper.length() >= best.duration())
      break;
    // A settling found for a neighbouring design is the first guess; the
    // design's own settling decides.
    const uint32_t least = uint32_t(std::ceil(shaper.length()));
    uint32_t settle = std::max(least, settled && settled->count(order) ? settled->at(order) : 0u);
    uint32_t length = 0, ramp = 0, own = 0;
    bool fits = false;
    Turn turn;
    Swing::Ringing quietly;
    if (config_.scan_turns)
      quietly = [&](uint32_t length, uint32_t ramp) {
        return ringing(shaper, length, ramp, std::max(double(length) + settle, double(floor)));
      };
    for (int pass = 0; pass < 4; pass++) {
      // The shortest arc that coasts on the next line for the settling, or,
      // where the turn lasts at least `floor`, that fits within it.
      bool placed = Swing::fastest(ends, shaper, l, settle - shaper.length(), length, ramp, 0, quietly);
      const bool unbounded = floor <= length + settle;
      const auto place = [&](uint32_t least) {
        return unbounded ? Swing::fastest(ends, shaper, l, settle - shaper.length(), length, ramp, least,
                                          quietly)
                         : Swing::within(ends, shaper, l, floor, least, length, ramp, quietly) &&
                               floor - length >= settle;
      };
      const auto rings = [&] {
        const double gap = unbounded ? double(length) + settle : double(floor);
        return ringing(shaper, length, ramp, gap) > quiet;
      };
      if (placed && !unbounded)
        placed = place(0);
      // A longer base arc, up to two resonance periods longer, where it
      // cancels more of the mode than the shaper alone.
      const uint32_t shortest = length, step = std::max<uint32_t>(16, uint32_t(tuned ? tuned / hz * 1e6 / 32 : 0));
      while ((config_.scan_turns || !unbounded) && placed && rings() && length < shortest + 64 * step)
        placed = place(length + step);
      if (!placed || rings())
        break;
      const uint32_t padded = unbounded ? settle : floor - length;
      const double gap = double(length) + padded;
      own = std::max(least, settling(shaper, length, ramp, gap));
      // A settling guessed from a neighbouring design may be longer than
      // this one needs: the next pass tries its own.
      if (own <= padded) {
        const Turn candidate = Turn::swung(ramp, length - 2 * ramp, shaper, padded);
        if (!fits || candidate.duration() < turn.duration())
          turn = candidate;
        fits = true;
        if (own == padded || !unbounded || !config_.scan_turns)
          break;
      }
      settle = own;
    }
    if (!fits)
      continue;
    if (settled)
      (*settled)[order] = turn.settle_us;
    if (!found || turn.duration() < best.duration()) {
      best = turn;
      found = true;
    }
  }
  return found;
}

std::shared_ptr<const Lane::Swung> Lane::swungOnto(const Reference &ref, uint64_t begin,
                                                   uint32_t gap) const {
  if (!model_ || !stillRaster(ref))
    return nullptr;
  // The lane leaves on a line: landed, held or inside a raster's row.
  const size_t i = preceding(double(begin));
  const Piece &p = pieces_[i];
  if (double(begin) < double(p.begin_us) + p.transfer_us)
    return nullptr;
  if (shaped(p.ref) && (!rastered(p.ref) || p.ref.shape.blank(p.ref.local(double(begin)))))
    return nullptr;
  const Series2 y = series(i, double(begin));
  const Vec2 from = y.value(), rate = y.derivative(1);
  if (peak(y.derivative(2)) > 1e-9)
    return nullptr;
  // The row's start on a volts, angle or direction target: where the
  // transfer lands does not move it.
  const Series2 o = ref.shape.series(0);
  const Series2 a = Series2::line(from, rate);
  const Series2 b =
      pointSeries(ref.target, Series2::line(o.value(), o.derivative(1)), double(begin));
  std::array<Swing::Ends, 2> pair;
  std::vector<double> key{double(gap)};
  Vec2 c[5], d[5];
  commandOf(a, c);
  commandOf(b, d);
  for (int axis = 0; axis < 2; axis++) {
    pair[size_t(axis)] = {lineOf(c, axis), lineOf(d, axis)};
    const Swing::Ends &e = pair[size_t(axis)];
    key.insert(key.end(), {e.from.value, e.from.rate, e.to.value, e.to.rate});
  }
  if (const auto *cached = transfers_->find(key))
    return *cached;
  // The shortest transfer, then, for one landing on the row's line, one
  // coasting on that line before landing when a longer one is asked for.
  std::shared_ptr<const Swung> shortest = gap ? swungOnto(ref, begin, 0) : nullptr;
  if (shortest && shortest->run_up > 0)
    return shortest->duration_us <= gap ? shortest : nullptr;
  if (gap && (!shortest || shortest->turn.duration() >= gap))
    return shortest && shortest->turn.duration() == gap ? shortest : nullptr;
  std::shared_ptr<const Swung> &found = transfers_->put(key, 512);
  Turn turn;
  if (!swingOf({pair[0], pair[1]}, gap, nullptr, turn) || (gap && turn.duration() != gap))
    return nullptr;
  auto out = std::make_shared<Swung>();
  out->from = from;
  out->rate = rate;
  // A mirror settling on the row's line longer than the run-up eases in
  // rides that line far back from the row's start: it settles at rest where
  // the run-up starts instead, and the run-up eases onto the row from there.
  // Coming to rest, the turn may coast at its caps: it keeps a transfer's
  // margins, which leave the fitted cubics room across its corners.
  if (const double run_up = runUp(ref, double(ref.phase_anchor_us)); !gap && turn.settle_us > run_up) {
    const Series2 rest = pointSeries(
        ref.target, Series2::line(o.value() - o.derivative(1) * (run_up / 2), Vec2{}), double(begin));
    std::array<Swing::Ends, 2> still = pair;
    Vec2 d[5];
    commandOf(rest, d);
    for (int axis = 0; axis < 2; axis++)
      still[size_t(axis)].to = {lineOf(d, axis).value, 0, 0};
    if (Turn settling; swingOf({still[0], still[1]}, 0, nullptr, settling, true)) {
      pair = still;
      turn = settling;
      out->run_up = run_up;
    }
  }
  const Swing::Ends both[2] = {pair[0], pair[1]};
  out->swing = swingAlong(both, turn, turn.duration(), turn.duration() + 1);
  out->turn = turn;
  const double length = 2.0 * turn.ramp_us + turn.coast_us + turn.shaper.length();
  out->duration_us = std::max(turn.duration(), uint32_t(std::ceil(length + out->run_up)));
  for (int axis = 0; axis < 2; axis++)
    out->onto[axis] = {pair[size_t(axis)].to.value, pair[size_t(axis)].to.rate, double(turn.duration())};
  found = out;
  return out;
}

void Lane::knots(uint64_t from, uint64_t until, std::vector<uint64_t> &out) const {
  // Mirror-time knots, moved to the command time of each axis.
  const auto add = [&](uint64_t t) {
    for (int a = 0; a < (model_ ? 2 : 1); a++) {
      const uint64_t shift = uint64_t(std::llround(delay_[a]));
      if (t >= shift && t - shift > from && t - shift <= until)
        out.push_back(t - shift);
    }
  };
  const uint64_t mirrorUntil = until + lead_us_;
  for (size_t i = 0; i < pieces_.size(); i++) {
    const Piece &p = pieces_[i];
    uint64_t end = mirrorUntil;
    if (i + 1 < pieces_.size()) {
      // A blend carries this piece's kinks through its transfer.
      const Piece &next = pieces_[i + 1];
      end = next.blend ? next.begin_us + next.transfer_us : next.begin_us;
    }
    if (end <= from || p.begin_us > mirrorUntil)
      continue;
    add(p.begin_us);
    if (p.transfer_us)
      add(p.begin_us + p.transfer_us);
    if (p.swung) {
      const Turn &turn = p.swung->turn;
      const double length = 2.0 * turn.ramp_us + turn.coast_us;
      for (int k = 0; k < turn.shaper.taps; k++)
        for (double u : {0.0, double(turn.ramp_us), length - turn.ramp_us, length})
          add(p.begin_us + uint64_t(std::lround(turn.shaper.at_us[k] + u)));
    }
    if (!shaped(p.ref))
      continue;
    const uint32_t P = p.ref.shape.period();
    const std::vector<uint32_t> inner = p.ref.shape.knots();
    const uint64_t lo = std::max(from, p.begin_us), hi = std::min(mirrorUntil, end);
    const int64_t anchor = int64_t(p.ref.phase_anchor_us);
    int64_t k = (int64_t(lo) - anchor) / int64_t(P) - 1;
    // A ring is smooth across its period; a raster restarts there.
    const bool restarts = p.ref.shape.kind != Shape::Kind::Ring;
    for (int64_t base = anchor + k * P; base <= int64_t(hi); base += P) {
      if (base >= 0 && restarts)
        add(uint64_t(base));
      for (uint32_t knot : inner)
        if (base + knot >= 0)
          add(uint64_t(base + knot));
    }
  }
  // A lap ends where it does: a kink within a shortest segment before would
  // push its end on, and is crossed as one so close behind a cut is.
  if (const auto &lap = pieces_.back().lap; lap && !lap->closed && !lap->too_long) {
    const uint64_t end = lap->from_us + pieces_.back().ref.shape.period();
    const auto close = [&](uint64_t t) { return t < end && t + config_.fit.min_us > end; };
    out.erase(std::remove_if(out.begin(), out.end(), close), out.end());
    if (end > from && end <= until)
      out.push_back(end);
  }
  std::sort(out.begin(), out.end());
  // A window's edge is no kink: within a shortest segment of one it would
  // only push that kink's knot out.
  const size_t kinks = out.size();
  for (const Window &w : windows_)
    for (const uint64_t edge : {w.open_us, w.close_us}) {
      const size_t before = out.size();
      add(edge);
      for (size_t j = before; j < out.size();) {
        const auto near = std::lower_bound(out.begin(), out.begin() + long(kinks),
                                           out[j] > config_.fit.min_us ? out[j] - config_.fit.min_us : 0);
        if (near != out.begin() + long(kinks) && *near < out[j] + config_.fit.min_us)
          out.erase(out.begin() + long(j));
        else
          j++;
      }
    }
  std::sort(out.begin(), out.end());
  out.erase(std::unique(out.begin(), out.end()), out.end());
}

Fault Lane::extend(uint64_t until) {
  Fault first = Fault::None;
  // Stop on a knot rather than cut a turn at `until`.
  const uint64_t horizon = until + config_.fit.max_us;
  // A tracked shape the lane cannot follow is rescued a bounded number of
  // times per call: holding a sample back, landing later, slowing its frame.
  unsigned rescues = 0;
  bool nearest = false;
  for (;;) {
    while (tail_.t_us < until) {
      if (const uint32_t n = lapSegments()) {
        const Piece::Lap &lap = *pieces_.back().lap;
        const uint32_t i = (tail_.next_seq - lap.seq) % n;
        if (i || config_.lap_segments) {
          emit(tail_, lap.segments[i]);
          continue;
        }
        pieces_.back().lap.reset();
      }
      const LanePath path{this};
      primeUntil(double(horizon + lead_us_));
      std::vector<uint64_t> ks;
      knots(tail_.t_us, horizon, ks);
      const auto past = std::lower_bound(ks.begin(), ks.end(), until);
      // A draw with no knot before the horizon ends at `until`, or one
      // shortest segment on: never on a sliver quantisation dominates.
      if (past == ks.end())
        ks.push_back(std::max(until, tail_.t_us + config_.fit.min_us));
      else
        ks.erase(past + 1, ks.end());
      Fault f = Fault::None;
      for (size_t i = 0; i < ks.size(); i++) {
        uint64_t k = ks[i];
        if (k < tail_.t_us + config_.fit.min_us) {
          if (i + 1 < ks.size())
            continue;
          k = tail_.t_us + config_.fit.min_us;
        }
        const Tail start = tail_;
        std::vector<Segment> out;
        FitOptions options = config_.fit;
        if (tail_.t_us < refitUntil_)
          options.max_us = std::min(options.max_us, refitMaxUs_);
        options.nearest = nearest;
        f = fit(path, tail_, k, config_.limits, options, out, hint_);
        departure_ = std::max(departure_, tail_.off_d);
        // Once a fault pins the stop, a brake from it is no farther out.
        if (f == Fault::None && first == Fault::None && !brakesWithin(start.p, out)) {
          out.clear();
          tail_ = start;
          f = Fault::Range;
        }
        Tail cursor = start;
        for (const Segment &s : out)
          emit(cursor, s);
        if (f != Fault::None)
          break;
        // A lap begun ends on a knot of its own; one ended is repeated.
        if (lapped())
          break;
      }
      if (f == Fault::None)
        continue;
      // A segment whose end the next cannot join or turn from is fitted again
      // shorter, or a sample beginning just after it sent begins later; a
      // transfer onto a track that moved more than it can follow lands
      // later, from where the lane is, instead of stopping it.
      if (tail_.t_us != stuck_ && rescues++ < MAX_RESCUES &&
          (((f == Fault::Join || f == Fault::Accel) && (refitting() || deferring(tail_.t_us))) ||
           holding(tail_.t_us) || relanding(tail_.t_us) || slowing(tail_.t_us)))
        continue;
      stuck_ = tail_.t_us;
      // What the caps cannot follow of a plan within the range is flown as
      // near as they allow.
      if (!nearest && peak(path.at(double(tail_.t_us) + config_.fit.min_us)) <= config_.limits.peak_d()) {
        nearest = true;
        continue;
      }
      fault_ = f;
      if (first == Fault::None)
        first = f;
      const Piece &current = pieces_[active(double(earliest()))];
      if (current.pinned && current.begin_us == earliest())
        return f;
      pin(Piece::stopping(tail_.t_us, {}));
    }
    // The next call goes on from this tail once it is sent: one the next
    // segment cannot leave is fitted again shorter while it is not.
    if (first != Fault::None || lapSegments() || leaves() || rescues++ >= MAX_RESCUES || !refitting())
      return first;
    until = std::max(until, refitUntil_);
  }
}

void Lane::emit(Tail &at, const Segment &s) {
  history_.push_back({at.next_seq, at.t_us, at.p, at.join, s});
  if (auto &lap = pieces_.back().lap; lap && !lap->closed && at.t_us >= lap->from_us)
    lap->segments.push_back(s);
  at.t_us += s.duration_us;
  at.p = s.p3();
  at.join = Join::after(s);
  at.next_seq++;
}

uint32_t Lane::lapSegments() const {
  const auto &lap = pieces_.back().lap;
  return lap && lap->closed ? uint32_t(lap->segments.size()) : 0;
}

void Lane::repeatLaps(uint32_t most) {
  config_.lap_segments = most;
  if (!most && !lapSegments())
    pieces_.back().lap.reset();
}

bool Lane::lapped() {
  Piece &p = pieces_.back();
  if (!config_.lap_segments || !model_ || !config_.scan_turns || !shaped(p.ref) ||
      p.ref.target.kind == Target::Kind::Track || !p.primed ||
      tail_.t_us + uint64_t(std::llround(std::min(delay_[0], delay_[1]))) < p.begin_us + p.transfer_us)
    return false;
  auto &lap = p.lap;
  if (lap && (lap->closed || lap->too_long))
    return false;
  const uint64_t end = lap ? lap->from_us + p.ref.shape.period() : 0;
  if (lap && tail_.t_us < end) {
    if (lap->segments.size() >= config_.lap_segments)
      *lap = {0, 0, {}, {}, false, true};
    return false;
  }
  // The next lap joins the end of this one as it joined the lap before it,
  // to the rounding of the pose.
  constexpr int ROUNDING_D = 2;
  if (lap && tail_.t_us == end) {
    const Segment &s = lap->segments.front();
    const Point16 from = lap->p0;
    if (std::abs(tail_.p.x - from.x) <= ROUNDING_D && std::abs(tail_.p.y - from.y) <= ROUNDING_D &&
        check(config_.limits, tail_.p, tail_.join, s) == Verdict::Ok) {
      lap->closed = true;
      return true;
    }
  }
  lap = Piece::Lap{tail_.next_seq, tail_.t_us, tail_.p, {}};
  return true;
}

void Lane::unlap() {
  auto &lap = pieces_.back().lap;
  if (!lap || lap->too_long)
    return;
  if (tail_.t_us < lap->from_us)
    lap.reset();
  else if (!lap->closed)
    lap->segments.resize(tail_.next_seq - lap->seq);
}

bool Lane::leaves() {
  const LanePath path{this};
  const uint64_t reach = tail_.t_us + 2u * config_.fit.max_us;
  std::vector<uint64_t> ks;
  knots(tail_.t_us, reach, ks);
  std::sort(ks.begin(), ks.end());
  const auto k = std::lower_bound(ks.begin(), ks.end(), tail_.t_us + config_.fit.min_us);
  Tail probe = tail_;
  std::vector<Segment> out;
  uint16_t hint = hint_;
  const Fault f =
      fit(path, probe, k == ks.end() ? reach : *k, config_.limits, config_.fit, out, hint);
  return !out.empty() || (f != Fault::Join && f != Fault::Accel);
}

bool Lane::refitting() {
  if (history_.empty())
    return false;
  const Emitted last = history_.back();
  if (last.seq < unsent_ || last.segment.duration_us < 2 * config_.fit.min_us)
    return false;
  refitUntil_ = tail_.t_us;
  refitMaxUs_ = uint16_t(last.segment.duration_us / 2);
  hint_ = refitMaxUs_;
  tail_ = {last.p0, last.join, last.t_us, last.seq};
  history_.pop_back();
  unlap();
  return true;
}

bool Lane::deferring(uint64_t at) {
  const uint64_t later = at + 2 * config_.fit.min_us;
  auto first = pieces_.begin() + 1;
  while (first != pieces_.end() && first->begin_us <= at)
    ++first;
  auto last = first;
  while (last != pieces_.end() && last->begin_us < later) {
    if (last->pinned)
      return false;
    ++last;
  }
  if (first == last)
    return false;
  Piece p = *std::prev(last);
  p.begin_us = later;
  pieces_.erase(first, last);
  insert(p);
  return true;
}

bool Lane::relanding(uint64_t at) {
  const size_t i = active(double(at));
  const Piece &p = pieces_[i];
  if (!model_ || i == 0 || p.pinned || p.ref.target.kind != Target::Kind::Track ||
      double(at) >= double(p.begin_us) + p.transfer_us || (!p.sized && p.begin_us == at))
    return false;
  Piece later = Piece::onto(at, p.ref);
  later.rescue = true;
  insert(later);
  unprimeFrom(at);
  relands_++;
  return true;
}

bool Lane::holding(uint64_t at) {
  const size_t i = active(double(at));
  const Piece &p = pieces_[i];
  if (i == 0 || p.pinned || p.rescue || p.begin_us != at ||
      p.ref.target.kind != Target::Kind::Track)
    return false;
  const Target &before = pieces_[i - 1].ref.target;
  if (before.kind != Target::Kind::Track || before.track.id != p.ref.target.track.id)
    return false;
  pieces_.erase(pieces_.begin() + long(i));
  unprimeFrom(at);
  holds_++;
  return true;
}

bool Lane::slowing(uint64_t at) {
  const size_t i = active(double(at));
  const Piece &p = pieces_[i];
  if (i == 0 || p.pinned || p.ref.target.kind != Target::Kind::Track)
    return false;
  const Track &track = p.ref.target.track;
  if (peak(track.velocity) <= TRACK_SLOWEST)
    return false;
  Piece slowed = Piece::onto(at, p.ref);
  slowed.rescue = true;
  Track &t = slowed.ref.target.track;
  t.direction = track.at(double(at));
  t.t_ref_us = at;
  // It coasts no longer than the track it slows, so it never runs farther.
  const uint64_t expiry = track.t_ref_us + track.max_age_us;
  t.max_age_us = expiry > at ? uint32_t(expiry - at) : 0;
  t.velocity = expiry > at && peak(track.velocity) / 2 > TRACK_SLOWEST ? track.velocity / 2 : Vec2{};
  insert(slowed);
  slows_++;
  return true;
}

Replacement Lane::take() {
  Replacement r;
  r.first_seq = unsent_;
  r.t_start_us = tail_.t_us;
  r.p0 = tail_.p;
  if (const uint32_t n = lapSegments()) {
    const uint32_t repeated = pieces_.back().lap->seq + n;
    r.fresh = repeated > unsent_ ? repeated - unsent_ : 0;
    r.back = n;
  }
  auto it = history_.end();
  while (it != history_.begin() && std::prev(it)->seq >= unsent_)
    --it;
  if (it != history_.end()) {
    r.t_start_us = it->t_us;
    r.p0 = it->p0;
  }
  for (; it != history_.end(); ++it)
    r.segments.push_back(it->segment);
  unsent_ = tail_.next_seq;
  return r;
}

Fault Lane::splice(uint64_t now, uint32_t lead, uint64_t &at) {
  const uint64_t target = now + lead;
  auto it = history_.begin();
  while (it != history_.end() && it->t_us < target)
    ++it;
  if (it != history_.end()) {
    tail_ = {it->p0, it->join, it->t_us, it->seq};
    history_.erase(it, history_.end());
    unsent_ = std::min(unsent_, tail_.next_seq);
    unlap();
    at = tail_.t_us;
    return Fault::None;
  }
  if (tail_.t_us >= target) {
    at = tail_.t_us;
    return Fault::None;
  }
  if (tail_.join.moving())
    return fault_ = Fault::Late;
  // The lane stood at its tail since: nothing planned after it was drawn.
  while (pieces_.size() > 1 && pieces_.back().begin_us > tail_.t_us)
    pieces_.pop_back();
  pieces_.push_back(Piece::standing(target, {double(tail_.p.x), double(tail_.p.y)}));
  tail_.t_us = target;
  at = target;
  return Fault::None;
}

void Lane::retire(uint64_t before) {
  while (!history_.empty() &&
         history_.front().t_us + history_.front().segment.duration_us <= before)
    history_.pop_front();
  primeUntil(double(before));
  while (pieces_.size() > 1 && pieces_[1].begin_us <= before &&
         (!pieces_[1].blend || pieces_[1].begin_us + pieces_[1].transfer_us <= before))
    pieces_.erase(pieces_.begin());
  while (!windows_.empty() && windows_.front().close_us <= before)
    windows_.erase(windows_.begin());
}

} // namespace Motion
