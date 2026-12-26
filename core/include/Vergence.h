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
#include <limits>
#include <memory>
#include <mutex>
#include <optional>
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
    Dof gains;  // per ms and `sensitivity`; pan.x serves both axes
    Dof limits; // pan and shift to both sides, verge from 0
    double sensitivity = 1, maxStep = 10, minScore = 0;
    bool hold = false;
    double maxAgeMs = 200;     // of a match
    double partnerMs = 300;    // between the two arrivals of a pair
    std::optional<double> skewMs; // between the two exposures of a pair
  };

  /** One fovea's place in the wide picture. */
  struct Match {
    Vec2 center;
    double score = 0;
    uint64_t seq = 0;
    int64_t stampNs = 0;
    std::vector<Vec2> rivals = {}; // other places that fit about as well
    bool faint = false;            // too weak a match to name any
    bool sharp = true;             // it fits here and not beside it
    bool tall = false;             // it fits as well above or below: its height says nothing
  };
  enum class Verdict { Held, Stepped, LowScore, Ambiguous, Stale, Skewed, NotFollowing };

  /** Settled: for LOCK_NS the steps moved no angle by more than LOCK_SPREAD, and the mean
   *  error is below LOCK_ERROR (rad). */
  static constexpr int64_t LOCK_NS = 1'000'000'000;
  static constexpr double LOCK_SPREAD = 0.05 * M_PI / 180, LOCK_ERROR = 0.1 * M_PI / 180;
  /** Matches without a rival before the target counts as one that does not repeat. */
  static constexpr int CLEAR_AFTER = 5;
  /** Matches in a row that name another place the nearest before an eye changes to it. */
  static constexpr int TAKE_AFTER = 10;
  /** Two places are about as near when their distances are within this ratio. */
  static constexpr double TIE = 0.75;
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

  /** Takes one eye's match, 0 = left. The match that completes a pair decides it, once
   *  per pair; nothing while the other eye's is still to come. The law steps only while
   *  the mirrors `follow`, and holds while an eye does not know which place it goes by. */
  std::optional<Verdict> match(int eye, const Match &m, int64_t now, bool follow = true) {
    // A producer that was replaced counts from the start again.
    if (latest_[eye] && m.seq < latest_[eye]->seq)
      restart();
    latest_[eye] = Arrived{m, now};
    latest_[eye]->center = seen_[eye].choose(m, targetAt(m.stampNs), clear(m));
    const auto &other = latest_[1 - eye];
    if (!other || m.seq < other->seq)
      return std::nullopt;
    if (params_.skewMs && std::abs(double(m.stampNs - other->stampNs)) > *params_.skewMs * 1e6)
      return Verdict::Skewed;
    if (double(now - other->at) > params_.partnerMs * 1e6 || m.seq - other->seq > PARTNER_FRAMES ||
        double(now - m.stampNs) > params_.maxAgeMs * 1e6) {
      settled_ = false;
      return Verdict::Stale;
    }
    if (other->seq <= stepped_)
      return std::nullopt;
    stepped_ = other->seq;
    ++pairs_;
    const auto verdict = step(now, m.stampNs, follow);
    held_ = verdict == Verdict::Ambiguous ? held_ + 1 : 0;
    if (verdict != Verdict::Stepped && (!held_ || held_ > CLEAR_AFTER)) // a lone hold moves nothing
      unsettle();
    return verdict;
  }

  uint64_t pairs() const { return pairs_; }
  bool settled() const { return settled_; }
  /** The target looks the same in more than one place. */
  bool repeating() const { return seen_[0].repeating > 0 || seen_[1].repeating > 0; }
  /** From here on each eye goes by the place nearest to the target. */
  void seed() { seen_ = {}; }
  /** Of the newest pair: how far each quantity is from where it should be. */
  std::optional<Dof> error() const { return error_; }
  /** The newest pair is one the law would step on. */
  bool clear() const { return latest_[0] && latest_[1] && clear(*latest_[0]) && clear(*latest_[1]); }
  std::array<double, 2> scores() const { return {score(0), score(1)}; }

  /** Eye `eye`'s turn away from the target's ray. */
  Vec2 offset(int eye) const { return {dof_.pan.x, dof_.pan.y + (eye ? -dof_.shift : dof_.shift)}; }
  double distanceMm() const { return dof_.verge > 0 ? params_.baselineMm / (dof_.verge * dof_.verge) : PARALLEL; }

private:
  static constexpr uint64_t PARTNER_FRAMES = 12;
  struct Arrived : Match {
    int64_t at = 0;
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

  /** Which of the places that fit an eye goes by; places are seen from the target. It is the
   *  nearest to the last one, unless two are about as near; one further than half their spacing
   *  has to stay the nearest for TAKE_AFTER matches. */
  struct Seen {
    Vec2 last, next; // the one it went by, and the one it may change to
    int times = 0;   // matches in a row that `next` was the nearest
    int repeating = 0;
    double spacing = std::numeric_limits<double>::infinity(); // the least between two places
    bool between = false; // none of them counts

    Vec2 choose(const Match &m, Vec2 target, bool trusted) {
      const auto apart = [](Vec2 a, Vec2 b) { return std::hypot(a.x - b.x, a.y - b.y); };
      std::vector<Vec2> places = m.rivals;
      places.push_back(m.center);
      for (auto &p : places)
        p = {p.x - target.x, p.y - target.y};
      std::ranges::sort(places, {}, [&](Vec2 p) { return apart(p, last); });
      const Vec2 nearest = places[0];
      if (places.size() > 1) {
        repeating = CLEAR_AFTER;
        for (size_t i = 1; i < places.size(); ++i)
          spacing = std::min(spacing, apart(places[i], nearest));
      } else if (repeating && !m.faint && !--repeating) // a faint match cannot name others
        spacing = std::numeric_limits<double>::infinity();
      if (2 * apart(nearest, last) <= spacing)
        times = TAKE_AFTER;
      else
        times = times && 2 * apart(nearest, next) <= spacing ? times + 1 : 1;
      next = nearest;
      between = times < TAKE_AFTER || (places.size() > 1 && apart(nearest, last) > TIE * apart(places[1], last));
      if (!between && trusted)
        last = nearest;
      return {nearest.x + target.x, nearest.y + target.y};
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

  /** The law steps on nothing else. */
  bool clear(const Match &m) const { return m.score >= params_.minScore && m.sharp; }
  double score(int eye) const { return latest_[eye] ? latest_[eye]->score : 0; }

  /** Where the target was when the frame was exposed; the newest when that is unknown. */
  Vec2 targetAt(int64_t ns) const {
    for (auto t = targets_.rbegin(); t != targets_.rend(); ++t)
      if (t->from <= ns)
        return t->px;
    return target();
  }

  void restart() {
    latest_ = {};
    stepped_ = 0;
    seed();
  }

  Verdict step(int64_t now, int64_t stampNs, bool follow) {
    error_.reset();
    if (!params_.lens)
      return Verdict::Held;
    const Vec2 l = params_.lens->angle(latest_[0]->center), r = params_.lens->angle(latest_[1]->center),
               t = params_.lens->angle(targetAt(stampNs));
    // The eyes turn opposite ways for a shift, hence its sign.
    error_ = Dof{{t.x - (l.x + r.x) / 2, t.y - (l.y + r.y) / 2}, r.x - l.x, (r.y - l.y) / 2};
    if (latest_[0]->tall || latest_[1]->tall)
      error_->pan.y = error_->shift = 0;
    if (params_.hold)
      return Verdict::Held;
    if (!follow)
      return Verdict::NotFollowing;
    if (!clear())
      return Verdict::LowScore;
    if (seen_[0].between || seen_[1].between)
      return Verdict::Ambiguous;
    const double dt = last_ ? std::min(double(now - *last_) / 1e6 * params_.sensitivity, params_.maxStep) : params_.maxStep;
    last_ = now;
    const auto &k = params_.gains;
    // Parallel is a limit, so scatter there could only turn the eyes in, never back: they leave
    // it once the errors, taken together, say so.
    inward_ = dof_.verge > 0 ? 0 : inward_ + (error_->verge - inward_) / INWARD_OVER;
    const double verge = dof_.verge > 0 || inward_ > LOCK_ERROR ? error_->verge : 0;
    dof_ = clamped({{dof_.pan.x + k.pan.x * error_->pan.x * dt, dof_.pan.y + k.pan.x * error_->pan.y * dt},
                    dof_.verge + k.verge * verge * dt,
                    dof_.shift + k.shift * error_->shift * dt});
    settle(now);
    return Verdict::Stepped;
  }

  Dof clamped(Dof d) const {
    const auto &m = params_.limits;
    const auto both = [](double v, double limit) { return std::clamp(v, -limit, limit); };
    return {{both(d.pan.x, m.pan.x), both(d.pan.y, m.pan.x)}, std::clamp(d.verge, 0.0, m.verge), both(d.shift, m.shift)};
  }

  Params params_;
  Dof dof_;
  std::array<std::optional<Arrived>, 2> latest_;
  std::deque<Target> targets_;
  std::optional<Dof> error_;
  std::optional<int64_t> last_;
  uint64_t stepped_ = 0, pairs_ = 0;
  std::array<Seen, 2> seen_;
  std::deque<Step> steps_;
  bool settled_ = false;
  int held_ = 0; // pairs in a row that were ambiguous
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
