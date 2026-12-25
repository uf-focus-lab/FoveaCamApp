// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The node kind `servo`: one eye's visual servo between its tracker and its mirror.
// spec: docs/spec/application/split-tracking.md#visual-servo

#include "ControlNode.h"
#include "EyeServo.h"
#include "MotionPose.h"
#include "MotionStream.h"
#include "TrackResult.h"

namespace {

using namespace Graph;
using Motion::Vec2;

Motion::Gains gainsIn(const Value &v) {
  return {v.number("kp").value_or(0), v.number("ki").value_or(0), v.number("kd").value_or(0)};
}

class ServoNode final : public ControlNode<Motion::Setpoint::Ptr> {
public:
  explicit ServoNode(const Build &a) : ControlNode(a, "aim", Motion::SETPOINT_TAG) { setParams(a.params); }
  ~ServoNode() override { stop(); }

  std::shared_ptr<PortPipe::InPort> inPort(const std::string &name) override {
    return name == "pose" ? pose_->port() : nullptr;
  }

  void setParams(const Value &p) override {
    const auto goal = pointIn(p.need("goal"));
    std::scoped_lock lock(mutex_);
    servo_.params.gains = gainsIn(p.need("gains"));
    servo_.params.goal = *goal;
    servo_.params.radPerPx = pointIn(p["radPerPx"]);
    servo_.params.maxStepRad = p.number("maxStepRad").value_or(Motion::EyeServo::Params{}.maxStepRad);
    if (const auto run = int64_t(p.number("run").value_or(0)); run != run_) {
      run_ = run;
      lost_ = false;
      *refused_ = Motion::Fault::None;
      run ? servo_.start(pointIn(p["from"])) : servo_.stop();
    }
    if (const auto resume = int64_t(p.number("resume").value_or(0)); resume != resume_) {
      resume_ = resume;
      restart_ = true;
    }
  }

protected:
  std::shared_ptr<PortPipe::InPort> reader(size_t i, const PortPipe::OutPort &from) override {
    return reading<TrackResult::Ptr>(i, from, "track", [this](const TrackResult::Ptr &r) {
      if (r)
        take(*r);
    });
  }

private:
  std::optional<Vec2> mirrorAt(int64_t ns) const {
    const auto view = pose_->view();
    const auto sample = view ? view->at({ns, ns, true}) : std::nullopt;
    return sample ? sample->angles : std::nullopt;
  }

  void take(const TrackResult &r) {
    const auto stamp = int64_t(r.deviceTimestamp);
    const double latencyMs = double(Arv::steadyNowNs() - stamp) / 1e6;
    std::optional<Vec2> correction;
    bool stepped = false;
    if (servo_.running() && !r.overridden && !r.found) {
      lost_ = servo_.miss();
    } else if (servo_.running()) {
      servo_.seen();
      if (!r.overridden)
        correction = servo_.correction({r.center.x, r.center.y});
      // A frame stamped ahead of now would read the latest aim, not the mirror
      // it was exposed through.
      const auto at = correction && latencyMs >= 0 ? mirrorAt(stamp) : std::nullopt;
      if (at) {
        if (std::exchange(restart_, false) || *refused_ != Motion::Fault::None)
          if (const auto now = mirrorAt(Arv::steadyNowNs()))
            servo_.restartAt(*now);
        stepped = true;
        aim(servo_.step(*at, *correction, stamp), stamp);
      }
      if (correction)
        ++(at ? used_ : skipped_);
    }
    show([&]() -> Value {
      Value::Object o{{"run", double(run_)},          {"found", r.found},
                      {"lost", lost_},                {"steering", servo_.running() && servo_.params.radPerPx},
                      {"stepped", stepped},           {"latencyMs", latencyMs},
                      {"used", double(used_)},        {"skipped", double(skipped_)},
                      {"aim", valueOf(servo_.aim().x, servo_.aim().y)}};
      if (const auto fault = refused_->load(); fault != Motion::Fault::None)
        o["refused"] = std::string(Motion::faultName(fault));
      if (r.found) {
        o["center"] = valueOf(r.center.x, r.center.y);
        o["bbox"] = Value::Object{{"x", r.bbox.x}, {"y", r.bbox.y}, {"width", r.bbox.width}, {"height", r.bbox.height}};
        o["errorPx"] = valueOf(r.center.x - servo_.params.goal.x, r.center.y - servo_.params.goal.y);
      }
      if (correction)
        o["correctionRad"] = valueOf(correction->x, correction->y);
      return o;
    });
  }

  void aim(Vec2 angle, int64_t atNs) {
    auto s = Motion::Setpoint::create();
    s->kind = Motion::Setpoint::Kind::Angles;
    s->value[0] = s->value[1] = angle;
    s->atNs = atNs;
    s->answer = [refused = refused_](Motion::Fault f, int) { *refused = f; };
    send(std::move(s));
  }

  const Motion::PoseInbox::Ptr pose_ = Motion::PoseInbox::create(id);
  const std::shared_ptr<std::atomic<Motion::Fault>> refused_ =
      std::make_shared<std::atomic<Motion::Fault>>(Motion::Fault::None);
  Motion::EyeServo servo_;
  int64_t run_ = 0, resume_ = 0;
  bool lost_ = false, restart_ = false;
  uint64_t used_ = 0, skipped_ = 0;
};

const Kind::Add servo{{
    .name = "servo",
    .ports = {{"track", {"track"}}},
    .params = {{"gains", "{ kp: number; ki: number; kd: number }"},
               {"goal", "Point2d"},
               {"radPerPx", "Point2d", true},
               {"maxStepRad", "number", true},
               {"run", "number", true},
               {"from", "Point2d", true},
               {"resume", "number", true}},
    .live = true,
    .output = false,
    .follows = true,
    .emits = "aim",
    .make = connected<ServoNode>,
}};

} // namespace
