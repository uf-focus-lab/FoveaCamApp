// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The node kinds `marker-servo` (one eye's marker detector to its mirror) and
// `marker-aim` (the wide camera's marker to both).
// spec: docs/spec/application/calibration.md#marker-servo

#include "ControlNode.h"
#include "MarkerResult.h"
#include "MarkerServo.h"
#include "MotionPose.h"
#include "MotionStream.h"

#include <Aravis/UndistortStream.h>
#include <opencv2/calib3d.hpp>

namespace {

using namespace Graph;
using Motion::Vec2;

/** The middle of marker `id`, px. */
std::optional<Vec2> centerOf(const MarkerDetectionResult &r, int id) {
  for (const auto &d : r.detections)
    if (d.id == id && !d.corners.empty()) {
      Vec2 sum;
      for (const auto &c : d.corners)
        sum = {sum.x + c.x, sum.y + c.y};
      return Vec2{sum.x / double(d.corners.size()), sum.y / double(d.corners.size())};
    }
  return std::nullopt;
}

/** Where the wide camera sees one marker, as an angle; the last one through a few misses. */
class WideMarker {
public:
  void setParams(const Value &p) {
    lens_ = p.present() ? Arv::calibrationIn(p.need("cal")) : nullptr;
    id_ = int(p.number("id").value_or(0));
  }
  void take(const MarkerDetectionResult &r) {
    if (!lens_)
      return;
    if (const auto at = centerOf(r, id_)) {
      const std::vector<cv::Point2d> px{{at->x, at->y}};
      std::vector<cv::Point2d> ray;
      cv::undistortPoints(px, ray, lens_->camera_matrix, lens_->dist_coeffs);
      angle_ = Vec2{std::atan(ray[0].x), std::atan(ray[0].y)};
      misses_ = 0;
    } else if (++misses_ >= Motion::MarkerServo::GONE_AFTER)
      angle_.reset();
  }
  const std::optional<Vec2> &angle() const { return angle_; }

private:
  CameraCalibration::Ptr lens_;
  int id_ = 0, misses_ = 0;
  std::optional<Vec2> angle_;
};

Motion::Setpoint::Ptr setpoint(bool angles, Vec2 at, const MarkerDetectionResult &r) {
  auto s = Motion::Setpoint::create();
  s->kind = angles ? Motion::Setpoint::Kind::Angles : Motion::Setpoint::Kind::Volts;
  s->value[0] = s->value[1] = at;
  s->atNs = r.stampNs;
  return s;
}

class MarkerServoNode final : public ControlNode<Motion::Setpoint::Ptr> {
public:
  explicit MarkerServoNode(const Build &a) : ControlNode(a, "aim", Motion::SETPOINT_TAG) { setParams(a.params); }
  ~MarkerServoNode() override { stop(); }

  std::shared_ptr<PortPipe::InPort> inPort(const std::string &name) override {
    return name == "pose" ? pose_->port() : nullptr;
  }

  void setParams(const Value &p) override {
    std::scoped_lock lock(mutex_);
    servo_.kp = p.number("kp").value();
    servo_.angles = p.oneOf<bool>("space", {{"volts", false}, {"angles", true}}, false);
    servo_.hold = pointIn(p["hold"]);
    id_ = int(p.number("id").value());
    if (const auto run = int64_t(p.number("run").value_or(0)); run != run_) {
      run_ = run;
      seeded_ = false;
    }
    focal_ = pointIn(p["focal"]);
    zoom_ = p.number("zoom").value_or(1);
    wide_.setParams(p["wide"]);
    const auto &drift = p["drift"];
    drift_ = {drift.number("x").value_or(0), drift.number("y").value_or(0), drift.number("roll").value_or(0)};
  }

protected:
  std::shared_ptr<PortPipe::InPort> reader(size_t i, const PortPipe::OutPort &from) override {
    return reading<MarkerDetectionResult::Ptr>(i, from, MARKER_TAG, [this, i](const MarkerDetectionResult::Ptr &r) {
      if (r)
        i == 0 ? steer(*r) : wide_.take(*r);
    });
  }

private:
  std::optional<Vec2> errorOf(Vec2 at, const Motion::PoseSample *pose, Vec2 size) const {
    if (!servo_.angles)
      return Vec2{at.x / size.x - 0.5, at.y / size.y - 0.5};
    if (!focal_ || !pose || !pose->steering) // a pixel has no angle without the wide lens
      return std::nullopt;
    return Motion::foveaPixelOffset(servo_.at(), pose->steering->homographyAt(servo_.at()), {size.x / 2, size.y / 2},
                                    *focal_, zoom_, at);
  }

  void steer(const MarkerDetectionResult &r) {
    const auto view = pose_->view();
    if (!view || !view->open())
      return;
    const auto now = Arv::steadyNowNs();
    const auto pose = view->at({now, now, true});
    std::unique_lock lock(answer_->mutex);
    if (!std::exchange(seeded_, true)) // a stream that has moved nothing yet stands at zero
      servo_.startAt(answer_->taken = !pose            ? Vec2{}
                                      : servo_.angles ? pose->commandAngles.value_or(Vec2{})
                                                      : pose->commandVolts);
    else if (answer_->fault != Motion::Fault::None)
      servo_.startAt(answer_->taken); // never past what the mirror took
    lock.unlock();
    const auto at = centerOf(r, id_);
    const auto error = at ? errorOf(*at, pose ? &*pose : nullptr, {double(r.size.width), double(r.size.height)})
                          : std::nullopt;
    const auto next = servo_.step(error, wide_.angle() ? Motion::withoutDrift(*wide_.angle(), drift_) : Vec2{},
                                  pose ? pose->rangeVolts : 0);
    if (next)
      aim(*next, r);
    show([&]() -> Value {
      Value::Object o{{"run", double(run_)}, {"seen", at.has_value()}, {"at", valueOf(servo_.at().x, servo_.at().y)}, {"limited", servo_.limited()}};
      std::scoped_lock lock(answer_->mutex);
      if (answer_->fault != Motion::Fault::None)
        o["refused"] = std::string(Motion::faultName(answer_->fault));
      return o;
    });
  }

  void aim(Vec2 at, const MarkerDetectionResult &r) {
    auto s = setpoint(servo_.angles, at, r);
    s->answer = [answer = answer_, at](Motion::Fault f, int) {
      std::scoped_lock lock(answer->mutex);
      answer->fault = f;
      if (f == Motion::Fault::None)
        answer->taken = at;
    };
    send(std::move(s));
  }

  struct Answer {
    std::mutex mutex;
    Motion::Fault fault = Motion::Fault::None;
    Vec2 taken; // the last setpoint the stream took
  };

  const Motion::PoseInbox::Ptr pose_ = Motion::PoseInbox::create(id);
  const std::shared_ptr<Answer> answer_ = std::make_shared<Answer>();
  Motion::MarkerServo servo_;
  int id_ = 0;
  WideMarker wide_;
  std::optional<Vec2> focal_;
  double zoom_ = 1;
  Motion::PointingDrift drift_;
  int64_t run_ = 0;
  bool seeded_ = false; // since the last `run`
};

/** Points both eyes where the wide camera sees a marker; at zero volts while it sees none. */
class MarkerAimNode final : public ControlNode<Motion::Setpoint::Ptr> {
public:
  explicit MarkerAimNode(const Build &a) : ControlNode(a, "aim", Motion::SETPOINT_TAG) { setParams(a.params); }
  ~MarkerAimNode() override { stop(); }

  void setParams(const Value &p) override {
    std::scoped_lock lock(mutex_);
    wide_.setParams(p);
  }

protected:
  std::shared_ptr<PortPipe::InPort> reader(size_t i, const PortPipe::OutPort &from) override {
    return reading<MarkerDetectionResult::Ptr>(i, from, MARKER_TAG, [this](const MarkerDetectionResult::Ptr &r) {
      if (!r)
        return;
      wide_.take(*r);
      auto s = setpoint(wide_.angle().has_value(), wide_.angle().value_or(Vec2{}), *r);
      s->answer = [taps = taps_](Motion::Fault f, int) {
        taps->show([&]() -> Value {
          return f == Motion::Fault::None ? Value::Object{} : Value::Object{{"refused", std::string(Motion::faultName(f))}};
        });
      };
      send(std::move(s));
    });
  }

private:
  WideMarker wide_;
};

const Kind::Add markerAim{{
    .name = "marker-aim",
    .ports = {{"wide", {MARKER_TAG}}},
    .params = {{"cal", "CameraCalibration"}, {"id", "number"}},
    .live = true,
    .output = false,
    .follows = true,
    .emits = "aim",
    .make = connected<MarkerAimNode>,
}};

const Kind::Add markerServo{{
    .name = "marker-servo",
    .ports = {{"marker", {MARKER_TAG}}, {"wide", {MARKER_TAG}}},
    .params = {{"id", "number"},
               {"kp", "number"},
               {"space", "\"volts\" | \"angles\"", true},
               {"run", "number", true},
               {"hold", "Point2d", true},
               {"focal", "Point2d", true},
               {"zoom", "number", true},
               {"wide", "{ cal: CameraCalibration; id: number }", true},
               {"drift", "{ x: number; y: number; roll?: number }", true}},
    .live = true,
    .output = false,
    .follows = true,
    .emits = "aim",
    .make = connected<MarkerServoNode>,
}};

} // namespace
