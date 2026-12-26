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
#include <memory>
#include <mutex>
#include <optional>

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
  };
  enum class Verdict { Held, Stepped, LowScore, Stale, Skewed, NotFollowing };

  void setParams(const Params &p) {
    params_ = p;
    dof_ = clamped(dof_);
  }
  const Params &params() const { return params_; }

  Dof dof() const { return dof_; }
  void set(Dof dof) { dof_ = clamped(dof); }

  /** The target from `now` on. */
  void aim(Vec2 px, int64_t now) {
    targets_.push_back({now, px});
    if (targets_.size() > 256)
      targets_.pop_front();
  }
  Vec2 target() const { return targets_.empty() ? Vec2{} : targets_.back().px; }

  /** Takes one eye's match, 0 = left. The match that completes a pair decides it, once
   *  per pair; nothing while the other eye's is still to come. The law steps only while
   *  the mirrors `follow`. */
  std::optional<Verdict> match(int eye, const Match &m, int64_t now, bool follow = true) {
    // A producer that was replaced counts from the start again.
    if (latest_[eye] && m.seq < latest_[eye]->seq)
      restart();
    latest_[eye] = Arrived{m, now};
    const auto &other = latest_[1 - eye];
    if (!other || m.seq < other->seq)
      return std::nullopt;
    if (params_.skewMs && std::abs(double(m.stampNs - other->stampNs)) > *params_.skewMs * 1e6)
      return Verdict::Skewed;
    if (double(now - other->at) > params_.partnerMs * 1e6 || m.seq - other->seq > PARTNER_FRAMES ||
        double(now - m.stampNs) > params_.maxAgeMs * 1e6)
      return Verdict::Stale;
    if (other->seq <= stepped_)
      return std::nullopt;
    stepped_ = other->seq;
    ++pairs_;
    return step(now, m.stampNs, follow);
  }

  uint64_t pairs() const { return pairs_; }
  /** Of the newest pair: how far each quantity is from where it should be. */
  std::optional<Dof> error() const { return error_; }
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
  }

  Verdict step(int64_t now, int64_t stampNs, bool follow) {
    error_.reset();
    if (!params_.lens)
      return Verdict::Held;
    const Vec2 l = params_.lens->angle(latest_[0]->center), r = params_.lens->angle(latest_[1]->center),
               t = params_.lens->angle(targetAt(stampNs));
    // The eyes turn opposite ways for a shift, hence its sign.
    error_ = Dof{{t.x - (l.x + r.x) / 2, t.y - (l.y + r.y) / 2}, r.x - l.x, (r.y - l.y) / 2};
    if (params_.hold)
      return Verdict::Held;
    if (!follow)
      return Verdict::NotFollowing;
    if (!(score(0) >= params_.minScore) || !(score(1) >= params_.minScore))
      return Verdict::LowScore;
    const double dt = last_ ? std::min(double(now - *last_) / 1e6 * params_.sensitivity, params_.maxStep) : params_.maxStep;
    last_ = now;
    const auto &k = params_.gains;
    dof_ = clamped({{dof_.pan.x + k.pan.x * error_->pan.x * dt, dof_.pan.y + k.pan.x * error_->pan.y * dt},
                    dof_.verge + k.verge * error_->verge * dt,
                    dof_.shift + k.shift * error_->shift * dt});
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
