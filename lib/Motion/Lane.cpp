// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include "Lane.h"

namespace Motion {

namespace {

struct LanePath {
  Lane *lane;
  Vec2 at(double t) const { return lane->at(t); }
  double tolerance(double t) const { return lane->tolerance(t); }
};

double phase(double t, uint64_t anchor, uint32_t period) {
  const double local = std::fmod(t - double(anchor), double(period));
  return local < 0 ? local + period : local;
}

// The shaping stage between a periodic shape and the steering map: the
// identity.
Vec2 shaping(Vec2 offset) { return offset; }

Vec2 shapeOffset(const Shape &shape, double phase) { return shaping(shape.offset(phase)); }

Vec2 rotated(Vec2 p, double rad) {
  const double c = std::cos(rad), s = std::sin(rad);
  return {c * p.x - s * p.y, s * p.x + c * p.y};
}

bool shaped(const Reference &r) {
  return r.shape.kind != Shape::Kind::None &&
         r.target.kind != Target::Kind::Code &&
         r.target.kind != Target::Kind::Volts && r.shape.period() > 0;
}

} // namespace

Lane::Lane(const LaneConfig &config) : config_(config) { reset({}, 0, 0); }

void Lane::reset(Point16 held, uint64_t t_us, uint32_t next_seq) {
  tail_ = {held, Join::rest(), t_us, next_seq};
  Piece rest{t_us, {Target::code({double(held.x), double(held.y)})}, true, 0};
  rest.primed = rest.pinned = true;
  pieces_.assign(1, rest);
  windows_.clear();
  history_.clear();
  unsent_ = next_seq;
  hint_ = 0;
  fault_ = Fault::None;
}

Vec2 Lane::reference(const Reference &r, double t) const {
  return point(r.target,
               shaped(r) ? shapeOffset(r.shape, phase(t, r.phase_anchor_us,
                                                      r.shape.period()))
                         : Vec2{},
               t);
}

Vec2 Lane::approach(const Reference &r, double t, double land) const {
  if (!shaped(r) || r.shape.kind != Shape::Kind::Raster || t >= land ||
      r.shape.raster.blank_us + r.shape.raster.flyback_us == 0)
    return reference(r, t);
  const double local = phase(land, r.phase_anchor_us, r.shape.period());
  const Vec2 from = r.shape.offset(local);
  const Vec2 row = from + (r.shape.offset(local + 1) - from) * (t - land);
  return point(r.target, shaping(row), t);
}

Vec2 Lane::point(const Target &target, Vec2 offset, double t) const {
  const auto toD = [&](Vec2 angle) { return voltsToD(config_.model.volts(angle)); };
  switch (target.kind) {
  case Target::Kind::Code:
    return target.value;
  case Target::Kind::Volts:
    return voltsToD(target.value);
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

Vec2 Lane::value(const Piece &p, double t) const {
  return approach(p.ref, t, double(p.begin_us) + p.transfer_us) + decay(p, t);
}

size_t Lane::active(double t) const {
  size_t i = 0;
  while (i + 1 < pieces_.size() && double(pieces_[i + 1].begin_us) <= t)
    i++;
  return i;
}

uint32_t Lane::transferTime(const Reference &ref, uint64_t begin, Vec2 x, Vec2 v,
                    bool smooth) const {
  const Vec2 settled = x - reference(ref, double(begin));
  if (peak(settled) < 0.25 && peak(v - approachRate(ref, double(begin), 0)) < 1e-4)
    return 0;
  const Limits &l = config_.limits;
  // `alone` judges the decay by itself; otherwise the whole path may also
  // use what the reference itself uses, up to the turn margin.
  const auto feasible = [&](uint32_t nominal, bool alone) {
    const uint32_t T = onRow(ref, begin, nominal);
    const double land = double(begin) + T;
    const Vec2 ev0 = v - approachRate(ref, double(begin), land);
    Piece p{begin, ref, true, T, smooth};
    p.e0 = x - approach(ref, double(begin), land);
    p.ev0 = ev0;
    p.progress = smooth ? Transfer{} : Transfer::of(T, config_.ramp_us);
    const int n = int(std::ceil(T / std::min(T / 64.0, 250.0)));
    const double h = double(T) / n, t0 = double(begin);
    double slew = 0, accel = 0, ownSlew = 0, ownAccel = 0, extent = 0;
    Vec2 a = value(p, t0), b = value(p, t0 + h);
    Vec2 da = decay(p, t0), db = decay(p, t0 + h);
    double refSlew = 0, refAccel = 0;
    Vec2 ra = a - da, rb = b - db;
    for (int i = 1; i <= n; i++) {
      const double t = t0 + (i + 1) * h;
      const Vec2 c = value(p, t), dc = decay(p, t), rc = c - dc;
      extent = std::max(extent, peak(b));
      slew = std::max(slew, peak(c - a) / (2 * h));
      accel = std::max(accel, peak(c - b * 2.0 + a) / (h * h));
      ownSlew = std::max(ownSlew, peak(dc - da) / (2 * h));
      ownAccel = std::max(ownAccel, peak(dc - db * 2.0 + da) / (h * h));
      refSlew = std::max(refSlew, peak(rc - ra) / (2 * h));
      refAccel = std::max(refAccel, peak(rc - rb * 2.0 + ra) / (h * h));
      a = b, b = c, da = db, db = dc, ra = rb, rb = rc;
    }
    const double moving = std::max(peak(v), peak(ev0)) * 1.001;
    const bool own = extent <= l.range_d &&
                     ownSlew <= std::max(config_.slew_margin * l.slew(), moving) &&
                     ownAccel <= config_.accel_margin * l.accel();
    if (alone)
      return own;
    const double slewCap = std::max({config_.slew_margin * l.slew(), moving,
                                     std::min(refSlew, config_.turn_margin * l.slew())});
    const double accelCap = std::max(config_.accel_margin * l.accel(),
                                     std::min(refAccel, config_.turn_margin * l.accel()));
    return own && slew <= slewCap && accel <= accelCap;
  };
  const uint32_t longest = config_.max_transfer_us;
  const uint32_t first = std::max<uint32_t>(2000, 8u * config_.fit.min_us);
  const auto shortest = [&](bool alone) -> uint32_t {
    uint32_t T = first;
    while (!feasible(T, alone)) {
      if (T >= longest)
        return 0;
      T = std::min(2 * T, longest);
    }
    if (T == first)
      return T;
    uint32_t lo = T / 2, hi = T;
    while (hi - lo > std::max<uint32_t>(100, hi / 50)) {
      const uint32_t mid = lo + (hi - lo) / 2;
      (feasible(mid, alone) ? hi : lo) = mid;
    }
    return hi;
  };
  if (const uint32_t T = shortest(false))
    return T;
  const uint32_t T = shortest(true);
  return T ? T : longest;
}

void Lane::prime(size_t i) {
  Piece &p = pieces_[i];
  if (p.primed)
    return;
  const double t = double(p.begin_us);
  Vec2 x{double(tail_.p.x), double(tail_.p.y)}, v = tail_.velocity();
  if (p.begin_us != tail_.t_us) {
    const Piece &before = pieces_[i - 1];
    struct {
      const Lane *lane;
      const Piece &piece;
      Vec2 at(double t) const { return lane->value(piece, t); }
    } path{this, before};
    x = value(before, t);
    v = detail::rate(path, t, -1);
  }
  if (p.ref.target.kind == Target::Kind::Code && p.smooth)
    p.ref.target.value = stop(x, v, p.begin_us);
  if (!p.sized)
    p.transfer_us = transferTime(p.ref, p.begin_us, x, v, p.smooth);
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
  primeUntil(t);
  return value(pieces_[active(t)], t);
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

double Lane::tolerance(double t) const {
  for (const Window &w : windows_)
    if (double(w.open_us) <= t && t < double(w.close_us))
      return config_.tolerance.exposed_d;
  const Piece &p = pieces_[active(t)];
  if (t < double(p.begin_us) + p.transfer_us)
    return config_.tolerance.blank_d;
  if (shaped(p.ref) &&
      p.ref.shape.blank(phase(t, p.ref.phase_anchor_us, p.ref.shape.period())))
    return config_.tolerance.blank_d;
  return config_.tolerance.exposed_d;
}

void Lane::schedule(Piece p) {
  p.begin_us = std::max(p.begin_us, tail_.t_us);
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

Vec2 Lane::stop(Vec2 x, Vec2 v, uint64_t at) const {
  Vec2 point = x;
  for (int i = 0; i < 2; i++)
    point = x + v * (transferTime({Target::code(point)}, at, x, v, true) / 2.0);
  return point;
}

void Lane::pin(Piece p) {
  p.begin_us = tail_.t_us;
  schedule(p);
  pieces_.back().pinned = true;
  prime(pieces_.size() - 1);
}

Fault Lane::follow(const Reference &ref, uint64_t at) {
  if (ref.shape.invalid())
    return Fault::Shape;
  schedule({at, ref, false, 0});
  return Fault::None;
}

Fault Lane::visit(const Reference &ref, uint64_t leave, uint64_t land) {
  if (ref.shape.invalid())
    return Fault::Shape;
  leave = std::max(leave, tail_.t_us);
  schedule({leave, ref, true, uint32_t(land > leave ? land - leave : 0)});
  return Fault::None;
}

void Lane::hold(uint64_t at) {
  at = std::max(at, tail_.t_us);
  const double t = double(at);
  schedule({at, {Target::code(this->at(t))}, false, 0, true});
}

void Lane::retrack(const Track &measured, uint64_t at) {
  at = std::max(at, tail_.t_us);
  primeUntil(double(at));
  const size_t i = active(double(at));
  for (size_t j = i + 1; j < pieces_.size(); j++) {
    Target &t = pieces_[j].ref.target;
    if (t.kind == Target::Kind::Track && t.track.id == measured.id)
      t.track = measured;
  }
  const Piece current = pieces_[i];
  const Target &target = current.ref.target;
  if (target.kind == Target::Kind::Track && target.track.id == measured.id) {
    const Window *exposure = nullptr;
    for (const Window &w : windows_)
      if (w.contains(at))
        exposure = &w;
    const TrackUpdate u = update(target.track, measured, at, exposure);
    const uint64_t next =
        i + 1 < pieces_.size() ? pieces_[i + 1].begin_us : UINT64_MAX;
    const uint64_t land = current.begin_us + current.transfer_us;
    Piece now{at, current.ref, current.sized && land > at,
              uint32_t(land > at ? land - at : 0)};
    now.ref.target.track = u.now;
    insert(now);
    if (u.deferred && u.later_us < next) {
      Piece later{u.later_us, current.ref, false, 0};
      later.ref.target.track = u.later;
      insert(later);
    }
  }
  unprimeFrom(at + 1);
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

uint32_t Lane::transferTo(const Reference &ref, uint64_t at) {
  at = std::max(at, tail_.t_us);
  const double t = double(at);
  return onRow(ref, at, transferTime(ref, at, this->at(t), rate(t, -1), false));
}

uint32_t Lane::onRow(const Reference &ref, uint64_t begin, uint32_t transfer) const {
  if (!transfer || !shaped(ref))
    return transfer;
  const double land = double(begin) + transfer;
  const double local = phase(land, ref.phase_anchor_us, ref.shape.period());
  return transfer + uint32_t(std::ceil(ref.shape.rowStart(local) - local));
}

void Lane::turnUse(const Reference &ref, const Shape &shape, const TurnLimits &l,
                   double &slew, double &accel) const {
  const Raster &r = shape.raster;
  const double t = double(ref.phase_anchor_us);
  const auto at = [&](double tau) { return point(ref.target, shape.offset(tau), t); };
  slew = accel = 0;
  const uint32_t stride = r.row_us + r.blank_us;
  for (unsigned row = 0; row < r.rows; row++) {
    const Turn &turn = row + 1u == r.rows ? r.back : r.turn;
    if (!turn.active())
      continue;
    const double from = double(row) * stride + r.row_us;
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

Fault Lane::fastest(Reference &ref, uint32_t period_us) const {
  if (ref.shape.kind != Shape::Kind::Raster)
    return Fault::Shape;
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
        return Fault::Slew;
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
    return Fault::Accel;
  ref.shape = best;
  return Fault::None;
}

void Lane::knots(uint64_t from, uint64_t until, std::vector<uint64_t> &out) const {
  const auto add = [&](uint64_t t) {
    if (t > from && t <= until)
      out.push_back(t);
  };
  for (size_t i = 0; i < pieces_.size(); i++) {
    const Piece &p = pieces_[i];
    const uint64_t end = i + 1 < pieces_.size() ? pieces_[i + 1].begin_us : until;
    if (end <= from || p.begin_us > until)
      continue;
    add(p.begin_us);
    if (p.transfer_us)
      add(p.begin_us + p.transfer_us);
    if (!shaped(p.ref))
      continue;
    const uint32_t P = p.ref.shape.period();
    const std::vector<uint32_t> inner = p.ref.shape.knots();
    const uint64_t lo = std::max(from, p.begin_us), hi = std::min(until, end);
    const int64_t anchor = int64_t(p.ref.phase_anchor_us);
    int64_t k = (int64_t(lo) - anchor) / int64_t(P) - 1;
    for (int64_t base = anchor + k * P; base <= int64_t(hi); base += P) {
      if (base >= 0)
        add(uint64_t(base));
      for (uint32_t knot : inner)
        if (base + knot >= 0)
          add(uint64_t(base + knot));
    }
  }
  for (const Window &w : windows_) {
    add(w.open_us);
    add(w.close_us);
  }
  std::sort(out.begin(), out.end());
  out.erase(std::unique(out.begin(), out.end()), out.end());
}

Fault Lane::extend(uint64_t until) {
  const LanePath path{this};
  Fault first = Fault::None;
  // Stop on a knot rather than cut a turn at `until`.
  const uint64_t horizon = until + config_.fit.max_us;
  while (tail_.t_us < until) {
    primeUntil(double(horizon));
    std::vector<uint64_t> ks;
    knots(tail_.t_us, horizon, ks);
    const auto past = std::lower_bound(ks.begin(), ks.end(), until);
    if (past == ks.end())
      ks.push_back(until);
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
      f = fit(path, tail_, k, config_.limits, config_.fit, out, hint_);
      Tail cursor = start;
      for (const Segment &s : out) {
        history_.push_back({cursor.next_seq, cursor.t_us, cursor.p, cursor.join, s});
        cursor.t_us += s.duration_us;
        cursor.p = s.p3();
        cursor.join = Join::after(s);
        cursor.next_seq++;
      }
      if (f != Fault::None)
        break;
    }
    if (f == Fault::None)
      continue;
    fault_ = f;
    if (first == Fault::None)
      first = f;
    const Piece &current = pieces_[active(double(tail_.t_us))];
    if (current.pinned && current.begin_us == tail_.t_us)
      return f;
    pin({tail_.t_us, {Target::code({})}, false, 0, true});
  }
  return first;
}

Replacement Lane::take() {
  Replacement r;
  r.first_seq = unsent_;
  r.t_start_us = tail_.t_us;
  r.p0 = tail_.p;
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
    at = tail_.t_us;
    return Fault::None;
  }
  if (tail_.t_us >= target) {
    at = tail_.t_us;
    return Fault::None;
  }
  if (tail_.join.moving())
    return fault_ = Fault::Late;
  const Reference current = pieces_[active(double(tail_.t_us))].ref;
  tail_.t_us = target;
  pin({target, current, false, 0});
  at = target;
  return Fault::None;
}

void Lane::retire(uint64_t before) {
  while (!history_.empty() &&
         history_.front().t_us + history_.front().segment.duration_us <= before)
    history_.pop_front();
  primeUntil(double(before));
  while (pieces_.size() > 1 && pieces_[1].begin_us <= before)
    pieces_.erase(pieces_.begin());
  while (!windows_.empty() && windows_.front().close_us <= before)
    windows_.erase(windows_.begin());
}

} // namespace Motion
