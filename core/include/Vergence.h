// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
#pragma once

// The vergence law: from where the two foveas lie in the wide picture to the pan,
// verge and vertical shift that put both on the target. Pure; not synchronized.
// spec: docs/spec/application/disparity-scope.md#control-law

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <deque>
#include <functional>
#include <iterator>
#include <limits>
#include <memory>
#include <mutex>
#include <optional>
#include <ranges>
#include <utility>
#include <vector>

#include <Motion/Calibration.h>

namespace Motion {

/** What the two eyes share: the ray's correction (rad), the square root of baseline
 *  over distance (0 is parallel), and half the vertical angle between them (rad). */
struct Dof {
  Vec2 pan;
  double verge = 0, shift = 0;
};

class Vergence {
public:
  struct Lens {
    Vec2 focal, center; // px of the wide picture
    Vec2 angle(Vec2 px) const {
      return {std::atan((px.x - center.x) / focal.x), std::atan((px.y - center.y) / focal.y)};
    }
  };
  struct Params {
    std::optional<Lens> lens; // unset: it never steps
    double baselineMm = 200;
    Dof share;  // of the measured error, taken in one step; pan.x serves both axes
    Dof limits; // pan and shift to both sides, verge from 0
    double minScore = 0;
    bool hold = false;
    double maxAgeMs = 200;     // of a match
    double partnerMs = 300;    // between the two arrivals of a pair, and of matches without any pair
  };

  /** Where a fovea's picture fits in the wide one. */
  struct Place {
    Vec2 center;
    double score = 0;
    bool sharp = true; // it fits here and not beside it
    bool tall = false; // it fits as well above or below: its height says nothing
  };
  struct Match {
    Vec2 center; // of the best place
    double score = 0;
    uint64_t seq = 0;
    int64_t stampNs = 0;           // of the wide picture
    std::vector<Place> others = {};
    bool sharp = true, tall = false; // as Place
    double width = std::numeric_limits<double>::infinity(); // of the fovea's view, wide px
    std::optional<int64_t> viewNs = {}; // of the fovea's picture, if not the wide one's
  };
  enum class Verdict { Held, Stepped, LowScore, Confirming, Ambiguous, Stale, NotFollowing };

  /** Settled: for LOCK_NS the steps moved no angle by more than LOCK_SPREAD, and the mean
   *  error is below LOCK_ERROR (rad). */
  static constexpr int64_t LOCK_NS = 1'000'000'000;
  static constexpr double LOCK_SPREAD = 0.05 * M_PI / 180, LOCK_ERROR = 0.1 * M_PI / 180;
  /** Pairs in a row without a place that leave a settled loop settled. */
  static constexpr int LONE = 5;
  /** Of an eye's last OVER pictures: so many have a place as the nearest before the eye takes
   *  it, and so many name another place where the target repeats. */
  static constexpr int OVER = 10, TAKE_AFTER = 8, NAMED = 3;
  /** Of the view's width: how far from its last place an eye takes one at once, and how far a
   *  place may stray while an eye that stands takes it. */
  static constexpr double NEAR = 0.25, STILL = 0.05;
  /** The mirrors stand this long after a write or a step: an estimate from their limits. */
  static constexpr int64_t MOVE_NS = 30'000'000;
  /** So far off a sum or a difference of the two eyes' places may be from what one depth gives,
   *  each way (rad): 16 px at the match's scale of 1. */
  static constexpr double SLACK = 0.005;
  /** Of the places that count, those that fit at least this share as well as the best are looked at. */
  static constexpr double ALIKE = 0.92;
  /** Two places are about as near when their distances differ by less than this share of the gap between them. */
  static constexpr double TIE = 0.15;
  /** A step takes no more of the error: near all of it, the scatter of the matches keeps the loop moving. */
  static constexpr double MOST_SHARE = 0.6;
  /** Pairs that the mean error at parallel runs over. */
  static constexpr double INWARD_OVER = 10;

  void setParams(const Params &p) {
    params_ = p;
    dof_ = clamped(dof_);
  }
  const Params &params() const { return params_; }

  Dof dof() const { return dof_; }
  void set(Dof dof) {
    dof_ = clamped(dof);
    unsettle();
  }

  /** The target from `now` on. */
  void aim(Vec2 px, int64_t now) {
    targets_.push_back({now, px});
    if (targets_.size() > 256)
      targets_.pop_front();
  }
  Vec2 target() const { return targets_.empty() ? Vec2{} : targets_.back().px; }

  /** Each eye's own turn on top of what they share (rad). */
  void trim(const std::array<Vec2, 2> &by) { trim_ = by; }

  /** Takes one eye's match, 0 = left. Two of the same wide picture are a pair, and a pair of new
   *  pictures, one of each eye, decides it; nothing until then, however many wide ones one is found in, and
   *  nothing while the mirrors may still move. The law steps only while the mirrors `follow`, and holds while an eye does not know which
   *  place it goes by. */
  std::optional<Verdict> match(int eye, const Match &m, int64_t now, bool follow = true) {
    // A producer that was replaced counts from the start again.
    if (!recent_[eye].empty() && m.seq < recent_[eye].back().seq)
      restart(now);
    auto &mine = recent_[eye];
    const int64_t view = m.viewNs.value_or(m.stampNs);
    ++read_[eye].matches;
    read_[eye].pictures += mine.empty() || view != mine.back().view;
    mine.push_back({m, now, view});
    if (mine.size() > PARTNER_FRAMES)
      mine.pop_front();
    const auto &others = recent_[1 - eye];
    const auto partner = std::ranges::find(others.rbegin(), others.rend(), m.seq, &Arrived::seq);
    if (partner == others.rend()) {
      const bool stalled = !others.empty() && m.seq > others.back().seq + PARTNER_FRAMES;
      if (!alone_)
        alone_ = now;
      if (!stalled && double(now - *alone_) <= params_.partnerMs * 1e6)
        return std::nullopt;
      settled_ = false;
      return Verdict::Stale;
    }
    alone_.reset();
    if (double(now - partner->at) > params_.partnerMs * 1e6 || double(now - m.stampNs) > params_.maxAgeMs * 1e6) {
      settled_ = false;
      return Verdict::Stale;
    }
    const std::array<const Arrived *, 2> pair{eye ? &*partner : &mine.back(), eye ? &mine.back() : &*partner};
    if (!stood(*pair[0]) || !stood(*pair[1]))
      return std::nullopt;
    place(pair, now);
    if (m.seq <= stepped_)
      return std::nullopt;
    stepped_ = m.seq;
    if (pair[0]->view <= viewed_[0] || pair[1]->view <= viewed_[1])
      return std::nullopt;
    viewed_ = {pair[0]->view, pair[1]->view};
    ++pairs_;
    const auto verdict = step(now, m.stampNs, follow);
    held_ = verdict == Verdict::Ambiguous || verdict == Verdict::Confirming ? held_ + 1 : 0;
    if (verdict != Verdict::Stepped && (!held_ || held_ > LONE)) // a lone hold moves nothing
      unsettle();
    return verdict;
  }

  uint64_t pairs() const { return pairs_; }
  bool settled() const { return settled_; }
  /** The target looks the same in more than one place. */
  bool repeating() const { return seen_[0].repeats() || seen_[1].repeats(); }
  /** Each eye goes by the place nearest to the target, in pictures from when the mirrors
   *  stand on what was written at `now`. */
  void seed(int64_t now) {
    seen_ = {};
    moved(now);
  }
  /** The mirrors move from `now` on: only pictures from when they stand count. */
  void moved(int64_t now) { from_ = now + MOVE_NS; }
  /** Of the newest pair: how far each quantity is from where it should be. */
  std::optional<Dof> error() const { return error_; }
  /** The newest pair is one the law would step on. */
  bool clear() const { return found_[0].place && found_[1].place; }
  /** What an eye has brought, and the place it goes by in the newest pair, from the target (px). */
  struct Read {
    uint64_t matches = 0, pictures = 0;
    std::optional<Vec2> place;
    size_t named = 0, counted = 0; // places the loop could step on, and those of them with a partner
    std::optional<int64_t> lagNs; // from the last step told to the match that first showed it
    Vec2 spread; // of the places of the last second (px, one standard deviation)
  };
  Read read(int eye) const {
    auto r = read_[eye];
    const auto &f = found_[eye];
    if (f.place)
      r.place = less(f.place->center, f.target);
    r.named = f.named;
    r.counted = f.counted;
    Vec2 mean, square;
    const auto &all = places_[eye];
    for (const auto &[at, p] : all) {
      mean = {mean.x + p.x / double(all.size()), mean.y + p.y / double(all.size())};
      square = {square.x + p.x * p.x / double(all.size()), square.y + p.y * p.y / double(all.size())};
    }
    r.spread = {std::sqrt(std::max(0.0, square.x - mean.x * mean.x)), std::sqrt(std::max(0.0, square.y - mean.y * mean.y))};
    return r;
  }
  /** Eye `eye`'s whole turn away from the target's ray, vergence included (rad). */
  Vec2 turned(int eye) const { return turned(eye, dof_) + trim_[eye]; }
  std::array<double, 2> scores() const { return {score(0), score(1)}; }

  /** The same without the vergence. */
  Vec2 offset(int eye) const { return Vec2{dof_.pan.x, dof_.pan.y + (eye ? -dof_.shift : dof_.shift)} + trim_[eye]; }
  double distanceMm() const { return dof_.verge > 0 ? params_.baselineMm / (dof_.verge * dof_.verge) : PARALLEL; }

private:
  static Vec2 less(Vec2 a, Vec2 b) { return {a.x - b.x, a.y - b.y}; }
  static Vec2 turned(int eye, const Dof &d) {
    const double side = eye ? -1 : 1; // the eyes turn towards each other, and apart in height
    return {d.pan.x + side * d.verge * d.verge / 2, d.pan.y + side * d.shift};
  }

  static constexpr uint64_t PARTNER_FRAMES = 12;
  struct Arrived : Match {
    int64_t at = 0, view = 0; // when it came, and the stamp of the fovea's picture
  };
  struct Target {
    int64_t from = 0;
    Vec2 px;
  };

  /** After a step: the angles it left, and the error it was for. */
  struct Step {
    int64_t at;
    std::array<double, 4> angles, error;
  };

  /** Which of the places that fit an eye goes by, seen from the target; of the matches the
   *  loop may step on. */
  struct Seen {
    /** A picture of the eye: its nearest place, and from there to the next one. */
    struct Picture {
      Vec2 nearest;
      double gap;
    };
    std::optional<Vec2> last; // the place it goes by
    std::deque<Picture> pictures;
    std::optional<int64_t> view; // the stamp of the newest
    double width = std::numeric_limits<double>::infinity(); // of the eye's view
    bool tied = false;       // two are about as near: none counts
    bool confirming = false; // it is not the nearest for long enough

    /** `wide`: the width of the eye's view; `of`: the stamp of the picture, of which the first match counts. */
    Vec2 choose(std::vector<Vec2> places, double wide, int64_t of) {
      const Vec2 from = last.value_or(Vec2{});
      std::ranges::sort(places, {}, [&](Vec2 p) { return apart(p, from); });
      const Vec2 nearest = places[0];
      double gap = std::numeric_limits<double>::infinity();
      for (size_t i = 1; i < places.size(); ++i)
        gap = std::min(gap, apart(places[i], nearest));
      if (view != of)
        pictures.push_back({nearest, gap});
      view = of;
      if (pictures.size() > OVER)
        pictures.pop_front();

      width = wide;
      const double still = std::min(spacing() / 2, width * STILL);
      confirming = !(last && apart(nearest, *last) <= reach()) &&
                   std::ranges::count_if(pictures, [&](const Picture &p) { return apart(p.nearest, nearest) <= still; }) < TAKE_AFTER;
      tied = places.size() > 1 && apart(places[1], from) - apart(nearest, from) < TIE * apart(places[1], nearest);
      if (!tied && !confirming)
        last = nearest;
      return nearest;
    }

    static double apart(Vec2 a, Vec2 b) { return std::hypot(a.x - b.x, a.y - b.y); }
    /** How far from its last place an eye takes one at once. */
    double reach(int named = NAMED) const { return std::min(spacing(named) / 2, width * NEAR); }
    bool repeats() const { return std::isfinite(spacing()); }
    /** Between two places; infinite where fewer than `least` pictures name another. */
    double spacing(int least = NAMED) const {
      std::vector<double> named;
      for (const auto &p : pictures)
        if (std::isfinite(p.gap))
          named.push_back(p.gap);
      if (named.size() < size_t(least))
        return std::numeric_limits<double>::infinity();
      const auto middle = named.begin() + std::ptrdiff_t(named.size() / 2);
      std::ranges::nth_element(named, middle);
      return *middle;
    }
  };

  void unsettle() {
    steps_.clear();
    settled_ = false;
  }

  void settle(int64_t now) {
    const auto &e = *error_;
    steps_.push_back({now,
                      {dof_.pan.x, dof_.pan.y, dof_.verge * dof_.verge, dof_.shift},
                      {e.pan.x, e.pan.y, e.verge, e.shift}});
    while (steps_.size() > 1 && steps_[1].at <= now - LOCK_NS)
      steps_.pop_front();
    settled_ = steps_.front().at <= now - LOCK_NS;
    for (size_t i = 0; settled_ && i < 4; ++i) {
      double low = steps_.front().angles[i], high = low, sum = 0;
      for (const auto &s : steps_) {
        low = std::min(low, s.angles[i]);
        high = std::max(high, s.angles[i]);
        sum += s.error[i];
      }
      settled_ = high - low <= LOCK_SPREAD && std::abs(sum) <= LOCK_ERROR * double(steps_.size());
    }
  }

  /** Both pictures of a match show the mirrors where they were told last. */
  bool stood(const Arrived &m) const { return std::min(m.stampNs, m.view) >= from_; }

  /** Which places of a pair count, and which one each eye goes by. */
  void place(const std::array<const Arrived *, 2> &pair, int64_t now) {
    std::array<std::vector<Place>, 2> named, counted;
    for (int e = 0; e < 2; ++e) {
      const auto &m = *pair[e];
      named[e] = m.others;
      named[e].insert(named[e].begin(), {m.center, m.score, m.sharp, m.tall});
      std::erase_if(named[e], [&](const Place &p) { return !(p.score >= params_.minScore && p.sharp); });
    }
    for (int e = 0; e < 2; ++e)
      std::ranges::copy_if(named[e], std::back_inserter(counted[e]), [&](const Place &p) {
        return std::ranges::any_of(named[1 - e], [&](const Place &q) {
          return e ? partners(q, p, targetAt(pair[0]->stampNs)) : partners(p, q, targetAt(pair[0]->stampNs));
        });
      });
    for (int e = 0; e < 2; ++e) {
      auto &f = found_[e];
      f = {{}, targetAt(pair[e]->stampNs), named[e].size(), counted[e].size()};
      auto &gone = places_[e];
      while (!gone.empty() && gone.front().first <= now - LOCK_NS)
        gone.pop_front();
      if (counted[e].empty())
        continue;
      time(e, counted[e], f.target, now);
      const double best = std::ranges::max(counted[e], {}, &Place::score).score;
      std::vector<Vec2> alike;
      for (const auto &p : counted[e])
        if (p.score >= ALIKE * best)
          alike.push_back(less(p.center, f.target));
      const Vec2 at = seen_[e].choose(std::move(alike), pair[e]->width, pair[e]->view);
      f.place = *std::ranges::min_element(counted[e], {}, [&](const Place &p) { return Seen::apart(less(p.center, f.target), at); });
      gone.emplace_back(now, at);
    }
  }

  /** Whether one depth would put the two eyes' places where they are, given how the eyes are turned.
   *  The target's own depth moves them apart by the same amount, so it cancels in their sum;
   *  nothing lies beyond infinity. A tall place has no height to compare. */
  bool partners(const Place &left, const Place &right, Vec2 target) const {
    if (!params_.lens)
      return false;
    const auto from = [&](const Place &p) { return less(params_.lens->angle(p.center), params_.lens->angle(target)); };
    const Vec2 l = from(left), r = from(right), tl = turned(0), tr = turned(1);
    return std::abs(l.x + r.x - tl.x - tr.x) <= SLACK && r.x - l.x >= tr.x - tl.x - SLACK &&
           (left.tall || right.tall || std::abs(r.y - l.y - tr.y + tl.y) <= SLACK);
  }

  /** The first match that has an eye's place over half the way of its last step tells the lag. */
  void time(int eye, const std::vector<Place> &places, Vec2 target, int64_t now) {
    if (!told_[eye])
      return;
    const auto &t = *told_[eye];
    const auto by = std::ranges::min(places | std::views::transform([&](const Place &p) { return less(less(p.center, target), t.place); }), {},
                                     [&](Vec2 p) { return Seen::apart(p, {}); });
    const double share = (by.x * t.by.x + by.y * t.by.y) / (t.by.x * t.by.x + t.by.y * t.by.y);
    if (share < 0.5)
      return;
    read_[eye].lagNs = now - t.at;
    told_[eye].reset();
  }

  double score(int eye) const { return found_[eye].place ? found_[eye].place->score : 0; }

  /** Where the target was when the frame was exposed; the newest when that is unknown. */
  Vec2 targetAt(int64_t ns) const {
    for (auto t = targets_.rbegin(); t != targets_.rend(); ++t)
      if (t->from <= ns)
        return t->px;
    return target();
  }

  void restart(int64_t now) {
    recent_ = {};
    alone_.reset();
    found_ = {};
    told_ = {};
    stepped_ = 0;
    viewed_ = NEVER;
    seed(now);
  }

  Verdict step(int64_t now, int64_t stampNs, bool follow) {
    error_.reset();
    if (!params_.lens)
      return Verdict::Held;
    if (clear()) {
      const Vec2 l = params_.lens->angle(found_[0].place->center), r = params_.lens->angle(found_[1].place->center),
                 t = params_.lens->angle(targetAt(stampNs));
      // The eyes turn opposite ways for a shift, hence its sign.
      error_ = Dof{{t.x - (l.x + r.x) / 2, t.y - (l.y + r.y) / 2}, r.x - l.x, (r.y - l.y) / 2};
      if (found_[0].place->tall || found_[1].place->tall)
        error_->pan.y = error_->shift = 0;
    }
    if (params_.hold)
      return Verdict::Held;
    if (!follow)
      return Verdict::NotFollowing;
    if (!error_)
      return Verdict::LowScore;
    if (seen_[0].tied || seen_[1].tied)
      return Verdict::Ambiguous;
    if (seen_[0].confirming || seen_[1].confirming)
      return Verdict::Confirming;
    // Parallel is a limit, so scatter there could only turn the eyes in, never back: they leave
    // it once the errors, taken together, say so.
    inward_ = dof_.verge > 0 ? 0 : inward_ + (error_->verge - inward_) / INWARD_OVER;
    const double verge = dof_.verge > 0 || inward_ > LOCK_ERROR ? error_->verge : 0;
    const auto after = [&](double part) {
      const auto of = [&](double share) { return std::clamp(share, 0.0, MOST_SHARE) * part; };
      return clamped({dof_.pan + error_->pan * of(params_.share.pan.x),
                      std::sqrt(std::max(0.0, dof_.verge * dof_.verge + verge * of(params_.share.verge))),
                      dof_.shift + error_->shift * of(params_.share.shift)});
    };
    // A place moves with its eye: by a quarter of the spacing, it is still nearer than the next
    // one by more than a tie. One picture that names another place is enough to go carefully.
    const Dof from = dof_, all = after(1);
    double turn = 0;
    for (int e = 0; e < 2; ++e)
      turn = std::max(turn, Seen::apart(turnedPx(e, from, all), {}));
    const double most = std::min(seen_[0].reach(1), seen_[1].reach(1)) / 2;
    dof_ = after(turn > most ? most / turn : 1);
    moved(now);
    for (int e = 0; e < 2; ++e)
      if (const Vec2 by = turnedPx(e, from, dof_); Seen::apart(by, {}) >= SHOWN)
        told_[e] = Told{now, *read(e).place, by};
    settle(now);
    return Verdict::Stepped;
  }

  /** How far eye `eye` turns from one pose to another, in px of the wide picture. */
  Vec2 turnedPx(int eye, const Dof &from, const Dof &to) const {
    const Vec2 a = turned(eye, from), b = turned(eye, to);
    return {(b.x - a.x) * params_.lens->focal.x, (b.y - a.y) * params_.lens->focal.y};
  }

  Dof clamped(Dof d) const {
    const auto &m = params_.limits;
    const auto both = [](double v, double limit) { return std::clamp(v, -limit, limit); };
    return {{both(d.pan.x, m.pan.x), both(d.pan.y, m.pan.x)}, std::clamp(d.verge, 0.0, m.verge), both(d.shift, m.shift)};
  }

  Params params_;
  Dof dof_;
  std::array<Vec2, 2> trim_;
  std::array<std::deque<Arrived>, 2> recent_; // of each eye, the newest last
  std::optional<int64_t> alone_; // since when matches come without a partner
  /** What the newest pair says of an eye. */
  struct Found {
    std::optional<Place> place;
    Vec2 target; // when the wide picture was exposed
    size_t named = 0, counted = 0;
  };
  std::array<Found, 2> found_;
  std::deque<Target> targets_;
  std::optional<Dof> error_;
  uint64_t stepped_ = 0, pairs_ = 0;
  static constexpr std::array<int64_t, 2> NEVER{std::numeric_limits<int64_t>::min(), std::numeric_limits<int64_t>::min()};
  std::array<int64_t, 2> viewed_ = NEVER; // the stamps of the pictures the last pair was of
  std::array<Read, 2> read_;
  std::array<std::deque<std::pair<int64_t, Vec2>>, 2> places_;
  /** A step large enough to be seen: when it was told, the eye's place then and how far it goes (px). */
  static constexpr double SHOWN = 2;
  struct Told {
    int64_t at;
    Vec2 place, by;
  };
  std::array<std::optional<Told>, 2> told_;
  std::array<Seen, 2> seen_;
  int64_t from_ = std::numeric_limits<int64_t>::min(); // when the mirrors stood after the last write
  std::deque<Step> steps_;
  bool settled_ = false;
  int held_ = 0; // pairs in a row that were without a place
  double inward_ = 0; // at parallel: the running mean of the vergence error
};

/** Whether both mirrors take what the law sends them, and the pose they took last. The
 *  answers come from another thread than the rest. */
class Following {
public:
  using Ptr = std::shared_ptr<Following>;
  /** How long an answer may be outstanding. */
  static constexpr int64_t ANSWER_NS = 100'000'000;

  /** A pose goes out; the answer to pass on for each eye. */
  static std::array<std::function<void(bool)>, 2> sent(const Ptr &self, Dof dof, int64_t now) {
    std::scoped_lock lock(self->mutex_);
    if (self->told() == self->sent_)
      self->waitingNs_ = now;
    const uint64_t n = ++self->sent_;
    const auto of = [&](int e) {
      return [self, n, dof, e](bool taken) {
        std::scoped_lock lock(self->mutex_);
        if (n <= self->eyes_[e].n)
          return;
        auto &eye = self->eyes_[e];
        eye.n = n;
        eye.taken = taken;
        if (taken) {
          eye.took = n;
          if (n > self->placed_)
            eye.dof = dof;
        }
      };
    };
    return {of(0), of(1)};
  }
  /** The operator puts the eyes on `dof`: taken or not, the loop goes on from there. */
  void place(Dof dof) {
    std::scoped_lock lock(mutex_);
    placed_ = sent_;
    for (auto &e : eyes_)
      e.dof = dof;
  }
  /** Both eyes took the newest pose, or its answer is still due. */
  bool on(int64_t now) const {
    std::scoped_lock lock(mutex_);
    return eyes_[0].taken && eyes_[1].taken && (told() == sent_ || now - waitingNs_ <= ANSWER_NS);
  }
  /** The newest pose both eyes took. */
  Dof pose() const {
    std::scoped_lock lock(mutex_);
    return eyes_[eyes_[1].took < eyes_[0].took].dof;
  }

private:
  struct Eye {
    uint64_t n = 0; // of the last answer
    bool taken = false;
    uint64_t took = 0; // the last one taken, and its pose
    Dof dof;
  };
  uint64_t told() const { return std::min(eyes_[0].n, eyes_[1].n); }

  mutable std::mutex mutex_;
  std::array<Eye, 2> eyes_;
  uint64_t sent_ = 0, placed_ = 0;
  int64_t waitingNs_ = 0;
};

} // namespace Motion
