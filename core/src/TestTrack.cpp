// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Test-only node `test-track`: what a tracker reports of a still target, seen through
// the mirror whose pose is linked to it.

#include "ControlNode.h"
#include "MotionPose.h"
#include "TrackResult.h"

#include <condition_variable>
#include <thread>

namespace {

using namespace Graph;
using Motion::Vec2;

class TestTrack final : public ControlNode<TrackResult::Ptr> {
public:
  explicit TestTrack(const Build &a) : ControlNode(a, "track", "track") {
    setParams(a.params);
    thread_ = std::thread([this] { run(); });
  }
  ~TestTrack() override { finish(); }
  void detach() override {
    finish();
    ControlNode::detach();
  }
  std::shared_ptr<PortPipe::InPort> inPort(const std::string &name) override {
    return name == "pose" ? pose_->port() : nullptr;
  }
  void setParams(const Value &p) override {
    std::scoped_lock lock(mutex_);
    hz_ = p.number("hz").value_or(50);
    latencyNs_ = int64_t(p.number("latencyMs").value_or(20) * 1e6);
    target_ = pointIn(p["target"]).value_or(Vec2{});
    goal_ = pointIn(p["goal"]).value_or(Vec2{});
    pxPerRad_ = p.number("pxPerRad").value_or(1000);
    found_ = p.flag("found").value_or(true);
  }

protected:
  std::shared_ptr<PortPipe::InPort> reader(size_t, const PortPipe::OutPort &) override { return nullptr; }

private:
  void finish() {
    {
      std::scoped_lock lock(mutex_);
      ended_ = true;
    }
    wake_.notify_all();
    if (thread_.joinable())
      thread_.join();
  }
  void run() {
    std::unique_lock lock(mutex_);
    for (uint64_t seq = 0; !ended_; ++seq) {
      const auto stamp = Arv::steadyNowNs();
      const auto view = pose_->view();
      const auto sample = view ? view->at({stamp, stamp, true}) : std::nullopt;
      const Vec2 mirror = sample ? sample->angles.value_or(Vec2{}) : Vec2{};
      wake_.wait_for(lock, std::chrono::nanoseconds(latencyNs_), [&] { return ended_; });
      if (ended_)
        return;
      auto r = TrackResult::create();
      r->found = found_;
      r->center = {goal_.x + (target_.x - mirror.x) * pxPerRad_, goal_.y + (target_.y - mirror.y) * pxPerRad_};
      r->bbox = cv::Rect(int(r->center.x) - 10, int(r->center.y) - 10, 20, 20);
      r->seq = seq;
      r->deviceTimestamp = uint64_t(stamp);
      send(r);
      show([&]() -> Value {
        return Value::Object{{"center", valueOf(r->center.x, r->center.y)}, {"stampNs", int64_t(stamp)}};
      });
      wake_.wait_for(lock, std::chrono::nanoseconds(std::max<int64_t>(int64_t(1e9 / hz_) - latencyNs_, 0)),
                     [&] { return ended_; });
    }
  }

  const Motion::PoseInbox::Ptr pose_ = Motion::PoseInbox::create(id);
  std::condition_variable wake_;
  std::thread thread_;
  double hz_ = 50, pxPerRad_ = 1000;
  int64_t latencyNs_ = 0;
  Vec2 target_, goal_;
  bool found_ = true, ended_ = false;
};

const Kind::Add testTrack{{
    .name = "test-track",
    .ports = {},
    .params = {{"hz", "number", true}, {"latencyMs", "number", true}, {"target", "Point2d", true},
               {"goal", "Point2d", true}, {"pxPerRad", "number", true}, {"found", "boolean", true}},
    .live = true,
    .output = false,
    .emits = "track",
    .test = true,
    .make = [](const Build &a) -> Node::Ptr { return std::make_shared<TestTrack>(a); },
}};

} // namespace
