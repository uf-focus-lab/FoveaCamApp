// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The node kind `vergence`: both eyes onto one target of the wide picture, a tracked
// one or an operator's.
// spec: docs/spec/application/disparity-scope.md#actuation

#include "Vergence.h"

#include <napi-helper.h>

#include "ControlNode.h"
#include "GraphModule.h"
#include "MatchResult.h"
#include "SteerResult.h"
#include "TrackPredictor.h"

namespace {

using namespace Graph;
using Motion::Dof;
using Motion::Vec2;
using Motion::Vergence;

constexpr const char *EYES[] = {"L", "R"};

const char *nameOf(Vergence::Verdict v) {
  switch (v) {
  case Vergence::Verdict::Held: return "held";
  case Vergence::Verdict::Stepped: return "stepped";
  case Vergence::Verdict::LowScore: return "low score";
  case Vergence::Verdict::Confirming: return "confirming";
  case Vergence::Verdict::Ambiguous: return "ambiguous";
  case Vergence::Verdict::Stale: return "stale";
  case Vergence::Verdict::Skewed: return "skewed";
  case Vergence::Verdict::NotFollowing: return "not following";
  }
  return "";
}

/** `from` with the quantities that `v` names. */
Dof dofIn(const Value &v, const Dof &from) {
  return {{v.number("panX").value_or(from.pan.x), v.number("panY").value_or(from.pan.y)},
          v.number("verge").value_or(from.verge),
          v.number("v_shift").value_or(from.shift)};
}
Value valueOfDof(const Dof &d) {
  return Value::Object{{"panX", d.pan.x}, {"panY", d.pan.y}, {"verge", d.verge}, {"v_shift", d.shift}};
}
/** One number per quantity; pan's serves both axes. */
Dof perDof(const Value &v) {
  const auto at = [&](const char *key) { return v.need(key).asNumber().value(); };
  return {{at("pan"), at("pan")}, at("verge"), at("v_shift")};
}

Vergence::Params paramsIn(const Value &p) {
  Vergence::Params next;
  if (const auto &lens = p["lens"]; lens.present())
    next.lens = Vergence::Lens{*pointIn(lens.need("focal")), *pointIn(lens.need("center"))};
  next.baselineMm = *p.number("baselineMm");
  next.gains = perDof(p.need("gains"));
  next.limits = perDof(p.need("limits"));
  next.sensitivity = *p.number("sensitivity");
  next.maxStep = p.number("maxStep").value_or(next.maxStep);
  next.minScore = *p.number("minScore");
  next.hold = p.flag("hold").value_or(false);
  next.maxAgeMs = p.number("maxAgeMs").value_or(next.maxAgeMs);
  next.partnerMs = p.number("partnerMs").value_or(next.partnerMs);
  next.skewMs = p.number("skewMs");
  return next;
}

class VergenceNode final : public ControlNode<SteerResult::Ptr> {
public:
  /** Misses in a row that lose the object. */
  static constexpr int LOST_AFTER = 10;

  explicit VergenceNode(const Build &a)
      : ControlNode(a, "steer", STEER_TAG), predictor_(TrackPredictor::create(a.id + "/predictor")) {
    setParams(a.params);
  }
  ~VergenceNode() override { stop(); }

  Status status() override {
    switch (verdict_) {
    case Vergence::Verdict::Ambiguous: return {"running", "match ambiguous: two places fit alike, one about as near as the other"};
    case Vergence::Verdict::Stale: return {"running", "match stale: its frame or its partner is too old to step on, or shows the pose before a write"};
    case Vergence::Verdict::NotFollowing: return {"running", "mirrors not following: nothing is integrated"};
    default: return {"running", {}};
    }
  }

  void setParams(const Value &p) override {
    const auto next = paramsIn(p);
    const double scale = *p.number("scale");
    const auto &set = p["set"];
    const auto n = set.present() ? int64_t(set.number("n").value()) : 0;
    const auto point = set.present() ? pointIn(set["point"]) : std::nullopt;
    const auto follow = int64_t(p.number("follow").value_or(0));
    std::array<Vec2, 2> turn;
    for (size_t e = 0; e < 2; ++e)
      turn[e] = pointIn(p["turn"][EYES[e]]).value_or(Vec2{});

    std::scoped_lock lock(mutex_);
    law_.setParams(next);
    if (next.lens)
      predictor_->lens(next.lens->focal, next.lens->center);
    scale_ = scale;
    turn_ = turn;
    bool send = false;
    if (follow != follow_) {
      follow_ = follow;
      law_.seed(Arv::steadyNowNs());
      send = std::exchange(tracking_, false);
      lost_ = false;
      misses_ = 0;
    }
    if (n != set_) {
      set_ = n;
      send = true;
      const auto aimed = [&] {
        const auto at = law_.target();
        const auto d = law_.dof();
        return std::array{at.x, at.y, d.pan.x, d.pan.y, d.verge, d.shift};
      };
      const auto before = aimed();
      if (point)
        law_.aim(*point, Arv::steadyNowNs());
      if (const auto &dof = set["dof"]; dof.present()) {
        law_.set(dofIn(dof, law_.dof()));
        following_->place(law_.dof());
      }
      if (const int64_t now = Arv::steadyNowNs(); aimed() != before)
        set.flag("keep").value_or(false) ? law_.moved(now) : law_.seed(now);
    }
    if (send)
      rest();
  }

protected:
  std::shared_ptr<PortPipe::InPort> reader(size_t i, const PortPipe::OutPort &from) override {
    if (i == 2)
      return reading<TrackResult::Ptr>(i, from, "track", [this](const TrackResult::Ptr &r) {
        if (r)
          take(*r);
      });
    return reading<MatchResult::Ptr>(i, from, MATCH_TAG, [this, eye = int(i)](const MatchResult::Ptr &r) {
      if (r)
        take(eye, *r);
    });
  }

private:
  void take(int eye, const MatchResult &r) {
    const auto centerAt = [&](const cv::Point2d &corner) {
      return Vec2{r.origin.x + (corner.x + r.rect.width / 2.0) / scale_,
                  r.origin.y + (corner.y + r.rect.height / 2.0) / scale_};
    };
    std::vector<Vec2> rivals;
    for (const auto &at : r.rivals)
      rivals.push_back(centerAt(at.corner));
    const auto pairs = law_.pairs();
    const int64_t now = Arv::steadyNowNs();
    const bool on = following_->on(now);
    if (!on)
      law_.set(following_->pose());
    const auto verdict = law_.match(eye, {centerAt(r.rect.tl()), r.score, r.seq, r.stampNs, std::move(rivals), r.sharp, r.tall,
                                         r.rect.width / scale_, r.needleNs}, now, on);
    if (!verdict)
      return;
    verdict_ = *verdict;
    if (*verdict == Vergence::Verdict::Stale)
      meter_.drop();
    // The next tracked frame carries the new pose itself.
    if (law_.pairs() != pairs && !tracking_)
      rest();
    describe();
  }

  void take(const TrackResult &r) {
    ++tracked_;
    const auto sample = predictor_->track(r);
    if (!follow_ || lost_)
      return;
    if (r.overridden || r.found)
      misses_ = 0;
    else if (++misses_ >= LOST_AFTER) {
      lost_ = true;
      tracking_ = false;
      rest();
    }
    if (r.found && !r.overridden) {
      tracking_ = true;
      box_ = r.bbox;
      law_.aim({r.center.x, r.center.y}, Arv::steadyNowNs());
      if (sample && law_.params().lens)
        steer(*sample);
    }
    describe();
  }

  /** Both eyes on the target's ray, standing still. */
  void rest() {
    if (!law_.params().lens)
      return;
    Motion::TrackSample still;
    still.direction = law_.params().lens->angle(law_.target());
    still.atNs = Arv::steadyNowNs();
    steer(still);
  }

  void steer(const Motion::TrackSample &ray) {
    auto s = SteerResult::create();
    auto answers = Motion::Following::sent(following_, law_.dof(), Arv::steadyNowNs());
    for (int e = 0; e < 2; ++e) {
      const Vec2 turn{law_.offset(e).x + turn_[e].x, law_.offset(e).y + turn_[e].y};
      s->eye[e] = Motion::TrackSample::create();
      s->eye[e]->direction = {ray.direction.x + turn.x, ray.direction.y + turn.y};
      s->eye[e]->velocity = ray.velocity;
      s->eye[e]->distanceMm = law_.distanceMm();
      s->eye[e]->atNs = ray.atNs;
      s->eye[e]->maxAgeUs = ray.maxAgeUs;
      s->eye[e]->answer = std::move(answers[size_t(e)]);
    }
    send(std::move(s));
  }

  void describe() {
    show([&]() -> Value {
      const auto at = law_.target();
      const auto [l, r] = law_.scores();
      const auto eye = [&](int e) {
        const auto read = law_.read(e);
        const auto turn = law_.turned(e);
        return Value(Value::Object{{"place", valueOf(read.place.x, read.place.y)}, {"turn", valueOf(turn.x, turn.y)},
                                   {"lagMs", read.lagNs ? Value(double(*read.lagNs) / 1e6) : Value()}, {"pictures", double(read.pictures)}, {"matches", double(read.matches)}});
      };
      Value::Object o{{"set", double(set_)},
                      {"dof", valueOfDof(law_.dof())},
                      {"target", valueOf(at.x, at.y)},
                      {"verdict", nameOf(verdict_)},
                      {"clear", law_.clear()},
                      {"settled", law_.settled()},
                      {"repeating", law_.repeating()},
                      {"pairs", double(law_.pairs())},
                      {"eyes", Value::Object{{EYES[0], eye(0)}, {EYES[1], eye(1)}}},
                      {"scores", Value::Object{{EYES[0], l}, {EYES[1], r}}},
                      {"track", Value::Object{{"follow", double(follow_)},
                                              {"results", double(tracked_)},
                                              {"tracking", tracking_},
                                              {"lost", lost_},
                                              {"bbox", tracking_ ? Value(Value::Object{{"x", box_.x},
                                                                                      {"y", box_.y},
                                                                                      {"width", box_.width},
                                                                                      {"height", box_.height}})
                                                                 : Value()}}}};
      if (const auto error = law_.error())
        o["error"] = valueOfDof(*error);
      return o;
    });
  }

  Vergence law_;
  const Motion::Following::Ptr following_ = std::make_shared<Motion::Following>();
  const std::unique_ptr<TrackPredictor> predictor_;
  double scale_ = 1; // match pixels per wide pixel
  std::array<Vec2, 2> turn_; // of each eye alone, rad
  int64_t set_ = 0, follow_ = 0;
  bool tracking_ = false, lost_ = false;
  int misses_ = 0;
  uint64_t tracked_ = 0;
  cv::Rect box_;
  std::atomic<Vergence::Verdict> verdict_ = Vergence::Verdict::Held;
};

const Kind::Add vergence{{
    .name = "vergence",
    .ports = {{"match L", {MATCH_TAG}}, {"match R", {MATCH_TAG}}, {.name = "track", .accepts = {"track"}, .optional = true}},
    .params = {{"scale", "number"},
               {"lens", "{ focal: Point2d; center: Point2d }", true},
               {"baselineMm", "number"},
               {"gains", "{ pan: number; verge: number; v_shift: number }"},
               {"limits", "{ pan: number; verge: number; v_shift: number }"},
               {"sensitivity", "number"},
               {"maxStep", "number", true},
               {"minScore", "number"},
               {"hold", "boolean", true},
               {"follow", "number", true},
               {"set", "{ n: number; point?: Point2d; dof?: { panX?: number; panY?: number; verge?: number; v_shift?: number }; keep?: boolean }", true},
               {"turn", "{ L: Point2d; R: Point2d }", true},
               {"maxAgeMs", "number", true},
               {"partnerMs", "number", true},
               {"skewMs", "number", true}},
    .live = true,
    .output = false,
    .follows = true,
    .emits = STEER_TAG,
    .make = connected<VergenceNode>,
}};

} // namespace

Napi::Value Graph::vergenceLaw(const Napi::CallbackInfo &info) {
  return Napi::Function::New(info.Env(), [law = std::make_shared<Vergence>()](const Napi::CallbackInfo &call) -> Napi::Value {
    const auto env = call.Env();
    try {
      const auto in = fromJs(call[0], "vergenceLaw");
      const auto ns = [](double ms) { return int64_t(ms * 1e6); };
      const int64_t now = ns(*in.number("now"));
      if (const auto &p = in["params"]; p.present())
        law->setParams(paramsIn(p));
      if (const auto &dof = in["dof"]; dof.present())
        law->set(dofIn(dof, law->dof()));
      if (const auto target = pointIn(in["target"])) {
        if (target->x != law->target().x || target->y != law->target().y)
          law->moved(now);
        law->aim(*target, now);
      }
      Value::Object out;
      if (const auto &pair = in["pair"]; pair.present())
        for (int eye = 0; eye < 2; ++eye)
          if (const auto verdict = law->match(eye, {*pointIn(pair.need(EYES[eye])), *pair.number("score"),
                                                    uint64_t(*pair.number("seq")), ns(*pair.number("at"))}, now))
            out["verdict"] = nameOf(*verdict);
      out["dof"] = valueOfDof(law->dof());
      if (const auto error = law->error())
        out["error"] = valueOfDof(*error);
      return toJs(env, out);
    }
    JS_EXCEPT(env.Undefined())
  }, "vergenceLaw");
}
