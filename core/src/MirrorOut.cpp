// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The node kind `mirror-out`: hands aims to the motion stream, which a session's lease
// links it to. It passes nothing on that comes from a sample too old to act on, and
// says so when nothing comes at all.
// spec: docs/spec/orchestration/stream-graph.md#control-paths

#include "ControlNode.h"
#include "MotionStream.h"
#include "SteerResult.h"

namespace {

using namespace Graph;

template <class Aim> class MirrorOut final : public ControlNode<Aim> {
  using Base = ControlNode<Aim>;

public:
  explicit MirrorOut(const Build &a, const char *tag)
      : Base(a, "command", tag), tag_(tag),
        eye_(a.params.oneOf<int>("eye", {{"L", 0}, {"R", 1}}, 0)) {
    setParams(a.params);
  }
  ~MirrorOut() override { this->stop(); }

  void setParams(const Value &p) override {
    const double ms = p.number("maxAgeMs").value_or(200);
    std::scoped_lock lock(this->mutex_);
    maxAgeNs_ = int64_t(ms * 1e6);
  }
  Status status() override {
    const int64_t gap = Arv::steadyNowNs() - arrivedNs_;
    if (gap > std::max<int64_t>(maxAgeNs_, 2 * periodNs_))
      return {"starved", "starved: no aim for " + std::to_string(gap / 1'000'000) + " ms, the eye holds"};
    return {"running", held_->stale ? "stale: the eye holds, its last sample was too old to act on" : ""};
  }

protected:
  std::shared_ptr<PortPipe::InPort> reader(size_t i, const PortPipe::OutPort &from) override {
    if constexpr (std::is_same_v<Aim, Motion::TrackSample::Ptr>)
      if (from.tag == STEER_TAG)
        return this->template reading<SteerResult::Ptr>(i, from, STEER_TAG, [this](const SteerResult::Ptr &s) {
          if (s)
            take(s->eye[eye_]);
        });
    return this->template reading<Aim>(i, from, tag_, [this](const Aim &aim) {
      if (aim)
        take(aim);
    });
  }

private:
  void take(const Aim &aim) {
    const int64_t now = Arv::steadyNowNs(), age = now - aim->atNs;
    periodNs_ = now - arrivedNs_.exchange(now);
    const bool stale = age > maxAgeNs_;
    if (stale)
      ++held_->dropped, this->meter_.drop();
    if (!held_->stale.exchange(stale) && stale)
      this->show([&]() -> Value { return held_->shown(); });
    if (stale)
      return;
    if constexpr (std::is_same_v<Aim, Motion::Setpoint::Ptr>)
      this->send(answering(*aim));
    else
      this->send(aim);
  }

  // The aim with its answer passed on and shown.
  Motion::Setpoint::Ptr answering(const Motion::Setpoint &aim) {
    auto s = std::make_shared<Motion::Setpoint>(aim);
    s->answer = [asked = aim.answer, atNs = aim.atNs, held = held_, taps = this->taps_](Motion::Fault f, int eye) {
      if (asked)
        asked(f, eye);
      taps->show([&]() -> Value {
        auto o = held->shown();
        o["ageMs"] = double(Arv::steadyNowNs() - atNs) / 1e6;
        if (f != Motion::Fault::None)
          o["refused"] = std::string(Motion::faultName(f));
        return o;
      });
    };
    return s;
  }

  struct Held {
    std::atomic<uint64_t> dropped = 0;
    std::atomic<bool> stale = false;
    Value::Object shown() const { return {{"stale", stale.load()}, {"dropped", double(dropped)}}; }
  };

  const char *const tag_;
  const int eye_; // of a `steer`, which aims both
  std::atomic<int64_t> maxAgeNs_ = 0;
  std::atomic<int64_t> periodNs_ = 0; // between the last two aims
  std::atomic<int64_t> arrivedNs_ = Arv::steadyNowNs();
  const std::shared_ptr<Held> held_ = std::make_shared<Held>();
};

const Kind::Add mirrorOut{{
    .name = "mirror-out",
    .ports = {{"aim", {"aim", "motion-track", STEER_TAG}}},
    .params = {{"maxAgeMs", "number", true}, {"eye", "\"L\" | \"R\"", true}},
    .live = true,
    .output = false,
    .follows = true,
    .emits = "command",
    .make = [](const Build &a) -> Node::Ptr {
      const auto made = [&](auto node) -> Node::Ptr {
        node->connect(a.inputs);
        return node;
      };
      const auto from = a.inputs[0]->outPort();
      if (from && (from->tag == Motion::TRACK_TAG || from->tag == STEER_TAG))
        return made(std::make_shared<MirrorOut<Motion::TrackSample::Ptr>>(a, Motion::TRACK_TAG));
      return made(std::make_shared<MirrorOut<Motion::Setpoint::Ptr>>(a, Motion::SETPOINT_TAG));
    },
}};

} // namespace
