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
  const Target &target = r.target;
  const Vec2 offset = shaped(r)
                          ? r.shape.offset(phase(t, r.phase_anchor_us,
                                                 r.shape.period()))
                          : Vec2{};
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

Vec2 Lane::referenceRate(const Reference &ref, double t) const {
  struct {
    const Lane *lane;
    const Reference &ref;
    Vec2 at(double t) const { return lane->reference(ref, t); }
  } path{this, ref};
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
  return reference(p.ref, t) + decay(p, t);
}

size_t Lane::active(double t) const {
  size_t i = 0;
  while (i + 1 < pieces_.size() && double(pieces_[i + 1].begin_us) <= t)
    i++;
  return i;
}

uint32_t Lane::transferTime(const Reference &ref, uint64_t begin, Vec2 x, Vec2 v,
                    bool smooth) const {
  const Vec2 e0 = x - reference(ref, double(begin));
  const Vec2 ev0 = v - referenceRate(ref, double(begin));
  if (peak(e0) < 0.25 && peak(ev0) < 1e-4)
    return 0;
  const Limits &l = config_.limits;
  const auto feasible = [&](uint32_t T) {
    Piece p{begin, ref, true, T, smooth};
    p.e0 = e0;
    p.ev0 = ev0;
    p.progress = smooth ? Transfer{} : Transfer::of(T, config_.ramp_us);
    const int n = int(std::ceil(T / std::min(T / 64.0, 250.0)));
    const double h = double(T) / n, t0 = double(begin);
    double slew = 0, accel = 0, refSlew = 0, refAccel = 0, extent = 0;
    Vec2 a = value(p, t0), b = value(p, t0 + h);
    Vec2 ra = reference(ref, t0), rb = reference(ref, t0 + h);
    for (int i = 1; i <= n; i++) {
      const double t = t0 + (i + 1) * h;
      const Vec2 c = value(p, t), rc = reference(ref, t);
      extent = std::max(extent, peak(b));
      slew = std::max(slew, peak(c - a) / (2 * h));
      accel = std::max(accel, peak(c - b * 2.0 + a) / (h * h));
      refSlew = std::max(refSlew, peak(rc - ra) / (2 * h));
      refAccel = std::max(refAccel, peak(rc - rb * 2.0 + ra) / (h * h));
      a = b, b = c, ra = rb, rb = rc;
    }
    return extent <= l.range_d &&
           slew <= std::max(config_.slew_margin * l.slew(), refSlew) &&
           accel <= std::max(config_.accel_margin * l.accel(), refAccel);
  };
  const uint32_t longest = config_.max_transfer_us;
  const uint32_t first = std::max<uint32_t>(2000, 8u * config_.fit.min_us);
  uint32_t T = first;
  while (!feasible(T)) {
    if (T >= longest)
      return longest;
    T = std::min(2 * T, longest);
  }
  if (T == first)
    return T;
  uint32_t lo = T / 2, hi = T;
  while (hi - lo > std::max<uint32_t>(100, hi / 50)) {
    const uint32_t mid = lo + (hi - lo) / 2;
    (feasible(mid) ? hi : lo) = mid;
  }
  return hi;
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
  p.e0 = p.transfer_us ? x - reference(p.ref, t) : Vec2{};
  p.ev0 = p.transfer_us ? v - referenceRate(p.ref, t) : Vec2{};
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
  return transferTime(ref, at, this->at(t), rate(t, -1), false);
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
  while (tail_.t_us < until) {
    primeUntil(double(until));
    std::vector<uint64_t> ks;
    knots(tail_.t_us, until, ks);
    if (ks.empty() || ks.back() < until)
      ks.push_back(until);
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
