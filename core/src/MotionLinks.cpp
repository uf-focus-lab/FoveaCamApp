// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include "MotionPlanner.h"
#include "PortPipe.h"

#include "utils/debug.h"

namespace Motion {

// The graph node every link of the stream begins or ends at.
constexpr const char *NODE_ID = "controller";

namespace {

// The exposure windows kept per eye, and how far from a window a frame's
// stamp may fall and still be that window's frame (the exposure-matched
// bricks' rule).
constexpr size_t POSE_WINDOWS = 64;
constexpr int64_t POSE_MATCH_NS = 2'000'000;

} // namespace

Stream::LinkPtr Stream::adopt(const std::function<LinkPtr()> &connect) {
  std::scoped_lock lk(linksMtx_);
  {
    std::scoped_lock ck(inlet_->mtx);
    if (!inlet_->stream)
      throw std::runtime_error("motion is closed");
  }
  std::erase_if(links_, [](const LinkPtr &l) {
    if (l->stats().open)
      return false;
    l->release();
    return true;
  });
  LinkPtr link = connect();
  links_.push_back(link);
  return link;
}

template <class P>
Stream::LinkPtr Stream::link(const PortPipe::OutPort &source, const char *tag,
                             const std::string &port,
                             std::function<void(Stream &, const P &)> deliver) {
  if (source.tag != tag)
    throw std::invalid_argument("motion " + port + " expects a \"" + tag + "\" port, not \"" +
                                source.tag + "\" (" + source.nodeId + ":" + source.name + ")");
  if (source.payload != std::type_index(typeid(P)))
    throw std::invalid_argument("motion " + port + ": payload type mismatch with " +
                                source.nodeId + ":" + source.name);
  auto inlet = inlet_;
  auto in = PortPipe::makeInPort<P>(NODE_ID, port, tag, [inlet, deliver](const P &item) {
    // The link's thread feeds the planner: it runs at the planner's priority.
    static thread_local const bool raised = (raisePriority(), true);
    (void)raised;
    std::scoped_lock lk(inlet->mtx);
    if (inlet->stream && item)
      deliver(*inlet->stream, item);
  });
  return adopt([&] { return source.connect(*in, {}); });
}

Stream::LinkPtr Stream::linkTrack(uint32_t id, const PortPipe::OutPort &source) {
  return link<TrackSample::Ptr>(
      source, TRACK_TAG, "track/" + std::to_string(id),
      [id](Stream &s, const TrackSample::Ptr &t) {
        TrackInput in;
        in.direction = t->direction;
        in.velocity = t->velocity;
        in.distanceMm = t->distanceMm;
        in.atNs = t->atNs;
        in.maxAgeUs = t->maxAgeUs;
        s.submitTrack(id, in, Source::Link);
      });
}

Stream::LinkPtr Stream::linkSetpoint(uint8_t eyes, const PortPipe::OutPort &source) {
  auto last = std::make_shared<int64_t>(INT64_MIN);
  const std::array<uint32_t, 2> granted{revoked_[0], revoked_[1]};
  const std::string port = eyes == (LEFT | RIGHT) ? "setpoint/both"
                           : eyes == LEFT         ? "setpoint/L"
                                                  : "setpoint/R";
  return link<Setpoint::Ptr>(source, SETPOINT_TAG, port,
                             [eyes, last, granted](Stream &s, const Setpoint::Ptr &p) {
                               // Claimed first: a halt in between supersedes it.
                               const Claim claim{eyes, s.claimed(), {}};
                               for (int e = 0; e < 2; e++)
                                 if (eyes & (1 << e) && s.revoked_[e] != granted[e])
                                   return;
                               if (p->atNs < *last)
                                 return;
                               *last = p->atNs;
                               Aim aim[2];
                               for (int e = 0; e < 2; e++)
                                 switch (p->kind) {
                                 case Setpoint::Kind::Volts:
                                   aim[e].target = Target::volts(p->value[e]);
                                   break;
                                 case Setpoint::Kind::Angles:
                                   aim[e].target = Target::angle(p->value[e]);
                                   break;
                                 case Setpoint::Kind::Direction:
                                   aim[e].target = Target::direction(p->value[0], p->distanceMm);
                                   break;
                                 }
                               const Refusal refused = s.unreachable(eyes, aim);
                               if (refused.fault == Fault::None)
                                 s.submitFollow(claim, aim, Source::Link);
                               if (p->answer)
                                 p->answer(refused.fault, refused.lane);
                             });
}

Stream::LinkPtr Stream::linkExposures(uint8_t camera, const PortPipe::InPort &sink) {
  const int c = camera == CAMERA_C ? 0 : camera == CAMERA_L ? 1 : camera == CAMERA_R ? 2 : -1;
  if (c < 0)
    throw std::invalid_argument("motion exposures: one camera of C, L or R");
  if (sink.tag != EXPOSURE_TAG)
    throw std::invalid_argument(std::string("motion exposures feed a \"") + EXPOSURE_TAG +
                                "\" port, not \"" + sink.tag + "\" (" + sink.nodeId + ":" +
                                sink.name + ")");
  if (sink.payload != std::type_index(typeid(ExposureEvent::Ptr)))
    throw std::invalid_argument("motion exposures: payload type mismatch with " + sink.nodeId +
                                ":" + sink.name);
  const auto &queue = exposureOut_[c];
  auto out = PortPipe::makeOutPort<ExposureEvent::Ptr>(
      NODE_ID, std::string("exposures/") + "CLR"[c], EXPOSURE_TAG, queue, queue.get());
  return adopt([&] { return out->connect(sink, {PortPipe::LinkOptions::Type::Fifo, 64}); });
}

Stream::LinkPtr Stream::linkRecords(const PortPipe::InPort &sink) {
  if (sink.tag != RECORD_TAG || sink.payload != std::type_index(typeid(ExposureRecordPtr)))
    throw std::invalid_argument(std::string("motion records feed a \"") + RECORD_TAG + "\" port, not \"" + sink.tag +
                                "\" (" + sink.nodeId + ":" + sink.name + ")");
  auto out = PortPipe::makeOutPort<ExposureRecordPtr>(NODE_ID, "records", RECORD_TAG, recordsOut_, recordsOut_.get());
  recordLinks_ = 1;
  return adopt([&] { return out->connect(sink, {PortPipe::LinkOptions::Type::Fifo, 64}); });
}

namespace {

// A pose view handed to a brick once; releasing the link closes the view.
// Open while the brick still holds the view.
class PoseLink : public PortPipe::Link {
public:
  PoseLink(PoseView::Ptr view, std::string from, std::string to, std::string portName)
      : view_(std::move(view)) {
    fromId = std::move(from);
    toId = std::move(to);
    port = std::move(portName);
    inPort = "pose";
    tag = POSE_TAG;
    type = PortPipe::LinkOptions::Type::Latest;
    PortPipe::registerLink(this);
  }
  ~PoseLink() override { release(); }

  PortPipe::LinkStats stats() const override {
    PortPipe::LinkStats s;
    s.open = !released_.load(std::memory_order_acquire) && view_.use_count() > 1;
    s.written = s.delivered = view_->served();
    return s;
  }

  void release() override {
    if (released_.exchange(true, std::memory_order_acq_rel))
      return;
    PortPipe::unregisterLink(this);
    view_->close();
  }
  void relink(PortPipe::InPort::Ptr in) override {
    (*std::static_pointer_cast<std::function<void(const PoseView::Ptr &)>>(in->sink))(view_);
  }

private:
  const PoseView::Ptr view_;
  std::atomic<bool> released_{false};
};

} // namespace

void Stream::recordWindow(int eye, ExposureWindow w) {
  std::scoped_lock lk(windowsMtx_);
  auto &windows = windows_[eye];
  if (windows.size() == POSE_WINDOWS)
    windows.pop_front();
  windows.push_back(w);
}

std::pair<int64_t, bool> Stream::exposureMidpoint(int eye, const FrameTime &frame) const {
  std::scoped_lock lk(windowsMtx_);
  const ExposureWindow *best = nullptr;
  int64_t bestDistance = POSE_MATCH_NS + 1;
  for (const auto &w : windows_[eye]) {
    const int64_t d = frame.stampNs < w.openNs    ? w.openNs - frame.stampNs
                      : frame.stampNs > w.closeNs ? frame.stampNs - w.closeNs
                                                  : 0;
    if (d < bestDistance) {
      bestDistance = d;
      best = &w;
    }
  }
  if (best)
    return {best->openNs + (best->closeNs - best->openNs) / 2, true};
  return {frame.midpointNs, false};
}

Stream::LinkPtr Stream::linkPose(uint8_t eye, const PortPipe::InPort &sink) {
  if (eye != LEFT && eye != RIGHT)
    throw std::invalid_argument("motion pose: one eye, L or R");
  if (sink.tag != POSE_TAG)
    throw std::invalid_argument(std::string("motion pose feeds a \"") + POSE_TAG + "\" port, not \"" +
                                sink.tag + "\" (" + sink.nodeId + ":" + sink.name + ")");
  if (sink.payload != std::type_index(typeid(PoseView::Ptr)))
    throw std::invalid_argument("motion pose: payload type mismatch with " + sink.nodeId + ":" +
                                sink.name);
  const int e = eye == LEFT ? 0 : 1;
  auto inlet = inlet_;
  auto view = std::make_shared<PoseView>([inlet, e](const FrameTime &frame) -> std::optional<PoseSample> {
    std::scoped_lock lk(inlet->mtx);
    const Stream *s = inlet->stream;
    if (!s)
      return std::nullopt;
    const auto [hostNs, exposed] =
        frame.exact ? std::pair{frame.midpointNs, false} : s->exposureMidpoint(e, frame);
    const auto pose = s->poseAt(hostNs);
    if (!pose || !pose->eyes[e].valid || !(frame.exact || pose->eyes[e].mirrorValid))
      return std::nullopt;
    const auto &eye = pose->eyes[e];
    PoseSample out;
    out.hostNs = hostNs;
    out.exposed = exposed;
    out.controllerUs = pose->controllerUs;
    out.volts = dToVolts(eye.mirrorValid ? eye.mirror : eye.d);
    out.commandVolts = dToVolts(eye.d);
    std::scoped_lock ck(s->configMtx_);
    if (!s->calibration_.eyes[e].raw) {
      out.angles = eye.mirrorValid ? eye.mirrorAngles : eye.angles;
      out.commandAngles = eye.angles;
    }
    out.rangeVolts = s->calibration_.limits[size_t(s->profile_)][e].range_d / double(Protocol::Limits::D_PER_VOLT);
    out.steering = s->calibration_.steering[e];
    return out;
  });
  return adopt([&]() -> LinkPtr {
    (*std::static_pointer_cast<std::function<void(const PoseView::Ptr &)>>(sink.sink))(view);
    return std::make_shared<PoseLink>(view, NODE_ID, sink.nodeId, std::string("pose/") + "LR"[e]);
  });
}

namespace {

// Catmull-Rom through the samples around `t`; the last sample holds.
} // namespace

std::optional<PoseAt> Stream::poseAt(int64_t hostNs) const {
  if (!clock_.valid())
    return std::nullopt;
  EyeModel models[2];
  {
    std::scoped_lock lk(configMtx_);
    models[0] = calibration_.eyes[0];
    models[1] = calibration_.eyes[1];
  }
  PoseAt out;
  out.controllerUs = clock_.toController(hostNs);
  const double t = out.controllerUs;
  journal_->poses(t, out.eyes);
  for (int e = 0; e < 2; e++) {
    EyePose &pose = out.eyes[e];
    if (models[e].raw)
      continue;
    if (pose.valid)
      pose.angles = models[e].angle(dToVolts(pose.d));
    if (pose.mirrorValid)
      pose.mirrorAngles = models[e].angle(dToVolts(pose.mirror));
  }
  return out;
}

} // namespace Motion
