// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Test-only nodes `test-track`, `test-marker` and `test-match`: what a tracker, a marker
// detector or a match reports of a still target, seen through the mirror whose pose is
// linked to it.

#include "ControlNode.h"
#include "MarkerResult.h"
#include "MatchResult.h"
#include "MotionPose.h"
#include "TrackResult.h"

#include <condition_variable>
#include <thread>

namespace {

using namespace Graph;
using Motion::Vec2;

template <typename Result> class TestTrack final : public ControlNode<typename Result::Ptr> {
  using Base = ControlNode<typename Result::Ptr>;
  using Base::id, Base::mutex_, Base::send, Base::show;

public:
  explicit TestTrack(const Build &a) : Base(a, a.kind.emits.c_str(), a.kind.emits.c_str()) {
    setParams(a.params);
    thread_ = std::thread([this] { run(); });
  }
  ~TestTrack() override { finish(); }
  void detach() override {
    finish();
    Base::detach();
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
    period_ = p.number("period").value_or(0);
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
      const Vec2 center{goal_.x + (target_.x - mirror.x) * pxPerRad_, goal_.y + (target_.y - mirror.y) * pxPerRad_};
      send(seenAt(center, seq, stamp));
      show([&]() -> Value {
        return Value::Object{{"center", valueOf(center.x, center.y)}, {"stampNs", int64_t(stamp)}};
      });
      wake_.wait_for(lock, std::chrono::nanoseconds(std::max<int64_t>(int64_t(1e9 / hz_) - latencyNs_, 0)),
                     [&] { return ended_; });
    }
  }

  /** A marker is number 7, in a picture twice the goal in size. */
  typename Result::Ptr seenAt(Vec2 at, uint64_t seq, int64_t stamp) const {
    if constexpr (std::is_same_v<Result, TrackResult>) {
      auto r = TrackResult::create();
      r->found = found_;
      r->center = {at.x, at.y};
      r->bbox = cv::Rect(int(at.x) - 10, int(at.y) - 10, 20, 20);
      r->seq = seq;
      r->deviceTimestamp = uint64_t(stamp);
      return r;
    } else if constexpr (std::is_same_v<Result, MatchResult>) {
      auto r = MatchResult::create();
      r->rect = cv::Rect(cvRound(at.x) - 10, cvRound(at.y) - 10, 20, 20);
      r->score = found_ ? 0.9 : 0.1;
      r->sharp = true;
      if (period_) {
        for (int k = -2; k <= 2; ++k)
          r->rivals.push_back({r->rect.tl() + cv::Point2d(int(k * period_), 0), r->score, true});
        r->rect.x = r->rivals[seq % 5].corner.x;
        r->rivals.erase(r->rivals.begin() + int(seq % 5));
      }
      // The app's two eyes are matched in one wide picture: its number is the same for both.
      r->seq = uint64_t(double(stamp) * hz_ / 1e9);
      r->stampNs = r->needleNs = stamp;
      return r;
    } else {
      auto r = Result::create(cv::Size(int(2 * goal_.x), int(2 * goal_.y)), stamp);
      const cv::Point2f c(float(at.x), float(at.y));
      if (found_)
        r->detections.push_back({7, {c + cv::Point2f(-9, -9), c + cv::Point2f(9, -9), c + cv::Point2f(9, 9), c + cv::Point2f(-9, 9)}});
      return r;
    }
  }

  const Motion::PoseInbox::Ptr pose_ = Motion::PoseInbox::create(id);
  std::condition_variable wake_;
  std::thread thread_;
  double hz_ = 50, pxPerRad_ = 1000;
  double period_ = 0; // px between the five places a match finds in turn, 0 for one place
  int64_t latencyNs_ = 0;
  Vec2 target_, goal_;
  bool found_ = true, ended_ = false;
};

const std::vector<Param> PARAMS = {{"hz", "number", true}, {"latencyMs", "number", true}, {"target", "Point2d", true},
               {"goal", "Point2d", true}, {"pxPerRad", "number", true}, {"found", "boolean", true}, {"period", "number", true}};

const Kind::Add testMarker{{
    .name = "test-marker",
    .ports = {},
    .params = PARAMS,
    .live = true,
    .output = false,
    .emits = MARKER_TAG,
    .test = true,
    .make = [](const Build &a) -> Node::Ptr { return std::make_shared<TestTrack<MarkerDetectionResult>>(a); },
}};

const Kind::Add testMatch{{
    .name = "test-match",
    .ports = {},
    .params = PARAMS,
    .live = true,
    .output = false,
    .emits = MATCH_TAG,
    .test = true,
    .make = [](const Build &a) -> Node::Ptr { return std::make_shared<TestTrack<MatchResult>>(a); },
}};

const Kind::Add testTrack{{
    .name = "test-track",
    .ports = {},
    .params = PARAMS,
    .live = true,
    .output = false,
    .emits = "track",
    .test = true,
    .make = [](const Build &a) -> Node::Ptr { return std::make_shared<TestTrack<TrackResult>>(a); },
}};

} // namespace
