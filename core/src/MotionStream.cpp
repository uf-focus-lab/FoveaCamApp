// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include "MotionStream.h"

#include <algorithm>
#include <array>
#include <cstring>
#include <chrono>
#include <cmath>
#include <future>

#if defined(__APPLE__)
#include <pthread.h>
#include <sys/qos.h>
#elif defined(_WIN32)
#include <windows.h>
#else
#include <pthread.h>
#include <sched.h>
#endif

#include <Aravis/ClockCalibration.h>

#include "utils/debug.h"

namespace Motion {

namespace L = Protocol::Limits;
using Controller::Failure;
using Protocol::Status;

namespace {

constexpr int64_t STATE_PERIOD_NS = 50'000'000;
constexpr int64_t STATE_RETRY_NS = 2'000'000;
constexpr int64_t LOOP_PERIOD_US = 1000;
constexpr uint32_t MAX_LEAD_US = 50'000;
constexpr uint64_t HEAD_HORIZON_US = 8000;
constexpr uint64_t RING_KEEP_US = 5'000'000;
constexpr uint64_t RETIRE_US = 50'000;
constexpr uint64_t REF_KEEP_US = 5'000'000;
constexpr uint64_t TRIGGER_KEEP_US = 10'000'000;
constexpr uint32_t TRIGGER_FREEZE_US = 1000;
constexpr int64_t HALT_WAIT_MS = 200;

void raisePriority() {
#if defined(__APPLE__)
  pthread_set_qos_class_self_np(QOS_CLASS_USER_INTERACTIVE, 0);
#elif defined(_WIN32)
  SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_HIGHEST);
#else
  sched_param param{};
  param.sched_priority = sched_get_priority_min(SCHED_FIFO);
  pthread_setschedparam(pthread_self(), SCHED_FIFO, &param);
#endif
}

int64_t hostNow() { return Arv::steadyNowNs(); }

template <typename Ack> std::optional<Point16> tailPose(const Ack &ack) {
  if constexpr (requires { ack.x; ack.y; })
    return Point16{ack.x, ack.y};
  else
    return std::nullopt;
}

std::optional<Point16> haltPose(const Packet::HaltAck &ack, int lane) {
  if constexpr (requires { ack.x[0]; ack.y[0]; })
    return Point16{ack.x[lane], ack.y[lane]};
  else
    return std::nullopt;
}

// The pose the controller brakes to from `p` moving at `v` (d/µs): constant
// deceleration at the acceleration cap from a velocity clamped to the slew.
Point16 brakeRest(Vec2 p, Vec2 v) {
  const auto axis = [](double p, double v) {
    const double slew = L::SLEW_D_PER_MS / 1e3;
    const double decel = L::ACCELERATION_D_PER_MS2 / 1e6;
    v = std::clamp(v, -slew, slew);
    const double end = p + v * (std::fabs(v) / decel) * 0.5;
    return int16_t(std::lround(std::clamp(end, -double(L::D_MAX), double(L::D_MAX))));
  };
  return {axis(p.x, v.x), axis(p.y, v.y)};
}

std::string statusName(Status s) {
  static const char *names[] = {
      "Ok",        "Malformed", "Unknown",  "Disabled",     "Busy",
      "Range",     "Late",      "Full",     "Timeout",      "Stale",
      "Slew",      "Acceleration", "Join",  "Gap",          "Cancelled",
      "Throttled", "SafeMode",  "Storage",  "Overlap"};
  const auto i = size_t(s);
  return i < sizeof(names) / sizeof(*names) ? names[i] : "Unknown";
}

std::string faultName(uint8_t kind) {
  static const char *names[] = {"unknown",  "underrun", "lateSplice",
                                "refusedWrite", "lateTick", "guard",
                                "storeRecord", "txDropped"};
  return kind < 8 ? names[kind] : "unknown";
}

std::string refusal(const Controller::Response &r) {
  if (r.failure == Failure::Rejected)
    return statusName(r.status) + (r.reason.empty() ? "" : ": " + r.reason);
  return r.reason.empty() ? "request failed" : r.reason;
}

uint8_t camerasOf(uint8_t eyes) {
  return (eyes & LEFT ? CAMERA_L : 0) | (eyes & RIGHT ? CAMERA_R : 0);
}

uint8_t eyesOf(uint8_t cameras) {
  return (cameras & CAMERA_L ? LEFT : 0) | (cameras & CAMERA_R ? RIGHT : 0);
}

} // namespace

struct Stream::Inbox {
  std::mutex mtx;
  std::condition_variable cv;
  std::deque<std::function<void(Planner &)>> queue;
  bool stopping = false;
  bool closed = false;

  void post(std::function<void(Planner &)> command) {
    {
      std::scoped_lock lk(mtx);
      if (closed)
        return;
      queue.push_back(std::move(command));
    }
    cv.notify_one();
  }
};

// Thread-owned planning state. Nothing here is touched from another thread.
struct Stream::Planner {
  struct Outgoing {
    uint32_t firstSeq;
    uint64_t tStart;
    Point16 p0;
    std::vector<Segment> segments;
    bool head;
  };

  struct RefEntry {
    uint64_t fromUs;
    Reference ref;
    uint64_t update;
  };

  struct Prefix {
    uint32_t firstSeq;
    uint64_t tStart;
    Point16 p0;
    std::vector<Segment> segments;
  };

  struct LaneCtl {
    std::unique_ptr<Lane> lane;
    std::unique_ptr<Lane> snapshot;
    Program program;
    std::optional<Reference> prepared;
    std::vector<Track> retracks;
    std::optional<Prefix> prefix;
    std::deque<Outgoing> outbox;
    std::deque<RefEntry> refs;
    uint32_t inFlight = 0;
    bool headInFlight = false;
    bool replan = false, reapply = false, recalibrate = false;
    bool resync = true;
    int64_t resyncSinceNs = 0;
    std::optional<Point16> rest; // exact pose the controller holds
    Point16 estimate;
    uint32_t playing = 0, tail = 0, free = L::LANE_SEGMENTS;
    bool braking = false;
    uint32_t refusals = 0;
  };

  struct Trigger {
    uint64_t key = 0;
    uint64_t openUs = 0;
    uint32_t pulseUs = 0;
    uint8_t cameras = 0;
    ExposureRecord::Origin origin = ExposureRecord::Origin::Request;
    uint32_t visitId = 0;
    size_t visitIndex = 0;
    uint64_t visitGen = 0;
    uint64_t requestId = 0;
    bool hasRef[2] = {false, false};
    Reference ref[2];
    uint64_t update[2] = {0, 0};
    std::string calibrationId;
    uint32_t lagUs = 0;
  };

  struct TrackEntry {
    TrackInput input;
    uint64_t update;
  };

  Stream &s;
  LaneCtl lanes[2];
  CalibrationInput calibration;
  std::map<uint32_t, TrackEntry> tracks;

  std::unique_ptr<Tour> tour;
  bool touring = false, repeat = false;
  std::vector<VisitRequest> visitTable;
  uint64_t visitGen = 0;
  size_t rotation = 0;

  std::vector<Trigger> triggerPlan;
  std::deque<Trigger> triggerQueue; // on the controller, IDs from queueBase
  uint32_t queueBase = 0;
  bool triggerInFlight = false;
  std::map<uint32_t, Trigger> fired;
  uint64_t nextKey = 1;

  uint32_t leadUs;
  double planCostUs = 0;
  bool started = false, halting = false, enabled = false, sawDisabled = false;
  bool stateInFlight = false, stateWanted = false;
  int64_t lastStateNs = 0, lastStateSentNs = 0, lastProbeNs = 0;
  std::optional<Packet::State> state;
  bool hostStale = false;
  Fault planFault[3] = {Fault::None, Fault::None, Fault::None};

  explicit Planner(Stream &stream) : s(stream), leadUs(stream.options_.leadUs) {
    for (int e = 0; e < 2; e++)
      lanes[e].lane = std::make_unique<Lane>(config(e));
    rebuildTour();
  }

  // ---- configuration --------------------------------------------------------

  LaneConfig config(int e) const {
    LaneConfig c;
    c.eye = e ? Eye::R : Eye::L;
    c.model = calibration.eyes[e];
    c.geometry = calibration.geometry;
    c.limits = calibration.limits;
    return c;
  }

  void rebuildTour() {
    tour = std::make_unique<Tour>(*lanes[0].lane, *lanes[1].lane, calibration.lagUs);
  }

  double now() const { return s.clock_.toController(hostNow()); }

  uint32_t depth(int e) const {
    return lanes[e].program.kind == Program::Kind::Scan && !touring
               ? s.options_.periodicDepthUs
               : s.options_.trackedDepthUs;
  }

  bool active(int e) const {
    return touring || lanes[e].program.kind != Program::Kind::Idle;
  }

  Target targetOf(const Aim &aim) const {
    if (aim.track) {
      const auto it = tracks.find(*aim.track);
      if (it != tracks.end())
        return Target::tracked(track(*aim.track, it->second));
    }
    return aim.target;
  }

  uint64_t updateOf(const Aim &aim) const {
    if (!aim.track)
      return 0;
    const auto it = tracks.find(*aim.track);
    return it == tracks.end() ? 0 : it->second.update;
  }

  Track track(uint32_t id, const TrackEntry &entry) const {
    Track t;
    t.id = id;
    t.direction = entry.input.direction;
    t.velocity = entry.input.velocity;
    t.distance_mm = entry.input.distanceMm;
    const double at = s.clock_.toController(entry.input.atNs) - calibration.lagUs;
    t.t_ref_us = uint64_t(std::max(0.0, at));
    t.max_age_us = entry.input.maxAgeUs;
    return t;
  }

  uint64_t anchorUs(int64_t hostNs) const {
    if (!hostNs)
      return 0;
    return uint64_t(std::max(0.0, s.clock_.toController(hostNs) - calibration.lagUs));
  }

  Reference referenceOf(const Program &p) const {
    Reference r{targetOf(p.aim)};
    if (p.kind == Program::Kind::Scan) {
      r.shape = p.shape;
      r.phase_anchor_us = anchorUs(p.phaseAnchorNs);
    }
    return r;
  }

  // ---- inputs ---------------------------------------------------------------

  void endTour(uint8_t keep) {
    if (!touring)
      return;
    touring = false;
    for (int e = 0; e < 2; e++)
      if (!(keep & (1 << e)))
        lanes[e].program = {};
    for (auto &l : lanes)
      l.replan = l.reapply = true;
  }

  void setPrograms(uint8_t eyes, const Program (&programs)[2]) {
    endTour(eyes);
    for (int e = 0; e < 2; e++) {
      if (!(eyes & (1 << e)))
        continue;
      lanes[e].program = programs[e];
      lanes[e].retracks.clear();
      lanes[e].replan = lanes[e].reapply = true;
    }
  }

  void setCalibration(CalibrationInput c) {
    calibration = std::move(c);
    for (auto &l : lanes)
      l.recalibrate = l.replan = l.reapply = true;
  }

  void setTrack(uint32_t id, const TrackInput &input, uint64_t update) {
    tracks[id] = {input, update};
    const Track measured = track(id, tracks[id]);
    if (touring) {
      for (const VisitRequest &v : visitTable)
        if (v.aim.track == id) {
          for (int e = 0; e < 2; e++) {
            lanes[e].retracks.push_back(measured);
            lanes[e].replan = lanes[e].reapply = true;
          }
          return;
        }
      return;
    }
    for (auto &l : lanes)
      if (l.program.kind != Program::Kind::Idle && l.program.aim.track == id) {
        l.retracks.push_back(measured);
        l.replan = true;
      }
  }

  void setVisits(std::vector<VisitRequest> list, bool repeatTour) {
    visitTable = std::move(list);
    visitGen++;
    rotation = 0;
    repeat = repeatTour;
    touring = !visitTable.empty();
    for (auto &l : lanes) {
      l.program = {};
      l.retracks.clear();
      l.replan = l.reapply = true;
    }
  }

  void expose(const ExposeRequest &r, uint64_t requestId) {
    Trigger t;
    t.key = nextKey++;
    t.cameras = r.cameras;
    t.pulseUs = r.pulseUs;
    t.requestId = requestId;
    t.calibrationId = calibration.id;
    t.lagUs = calibration.lagUs;
    const double n = now();
    const uint8_t eyes = eyesOf(r.cameras);
    if (r.atNs) {
      t.openUs = uint64_t(std::max(0.0, s.clock_.toController(*r.atNs)));
    } else {
      uint64_t land = uint64_t(n) + leadUs;
      for (int e = 0; e < 2; e++)
        if (eyes & (1 << e))
          land = std::max(land, lanes[e].lane->landing(n + leadUs) + calibration.lagUs);
      t.openUs = land + r.afterSettleUs;
    }
    for (const Trigger &other : triggerPlan)
      if ((other.cameras & t.cameras) && t.openUs < other.openUs + other.pulseUs &&
          other.openUs < t.openUs + t.pulseUs)
        return failLocally(t, Status::Overlap);
    if (t.openUs < uint64_t(n) + leadUs)
      return failLocally(t, Status::Late);
    const Window command{t.openUs - std::min<uint64_t>(t.openUs, calibration.lagUs),
                         t.openUs + t.pulseUs - std::min<uint64_t>(t.openUs, calibration.lagUs)};
    for (int e = 0; e < 2; e++)
      if (eyes & (1 << e)) {
        lanes[e].lane->expose(command);
        lanes[e].replan = true;
      }
    insertTrigger(std::move(t));
  }

  void insertTrigger(Trigger t) {
    auto it = std::upper_bound(triggerPlan.begin(), triggerPlan.end(), t.openUs,
                               [](uint64_t open, const Trigger &x) { return open < x.openUs; });
    it = triggerPlan.insert(it, std::move(t));
    for (++it; it != triggerPlan.end() && it->openUs <= std::prev(it)->openUs; ++it)
      it->openUs = std::prev(it)->openUs + 1;
  }

  void halt() {
    endTour(0);
    for (auto &l : lanes) {
      l.program = {};
      l.retracks.clear();
      l.replan = l.reapply = false;
    }
    sendHalt();
  }

  // ---- controller events ----------------------------------------------------

  void sendHalt() {
    halting = true;
    const int64_t sent = hostNow();
    auto inbox = s.inbox_;
    s.link_->halt([inbox, sent](Controller::Result<Packet::HaltAck> &&r) {
      const int64_t received = hostNow();
      inbox->post([r = std::move(r), sent, received](Planner &p) {
        p.onHalt(r, sent, received);
      });
    });
  }

  void onHalt(const Controller::Result<Packet::HaltAck> &r, int64_t sent, int64_t received) {
    halting = false;
    if (!r.ok()) {
      fault("halt", -1, refusal(r.response));
      if (!started)
        started = true;
      return;
    }
    s.clock_.add(sent, received, r.ack.now);
    started = true;
    for (const Trigger &t : triggerPlan)
      if (std::none_of(triggerQueue.begin(), triggerQueue.end(),
                       [&](const Trigger &q) { return q.key == t.key; }))
        failLocally(t, Status::Cancelled);
    for (size_t i = 0; i < triggerQueue.size(); i++)
      fired[queueBase + uint32_t(i)] = triggerQueue[i];
    triggerPlan.clear();
    triggerQueue.clear();
    queueBase = r.ack.tail_id;
    for (int e = 0; e < 2; e++) {
      LaneCtl &l = lanes[e];
      l.outbox.clear();
      l.snapshot.reset();
      l.prefix.reset();
      l.tail = r.ack.tail_seq[e];
      l.rest = haltPose(r.ack, e);
      if (!l.rest)
        l.estimate = estimateAt(e, double(r.ack.now));
      l.resync = true;
      l.resyncSinceNs = received;
    }
    stateWanted = true;
  }

  Point16 estimateAt(int e, double t) {
    std::scoped_lock lk(s.ringMtx_);
    const auto &ring = s.ring_[e];
    if (ring.empty())
      return lanes[e].lane->tail().p;
    const SentSegment &last = ring.back();
    if (t >= double(last.tUs) + last.segment.duration_us) {
      const Segment &g = last.segment;
      return brakeRest({double(g.p3x), double(g.p3y)},
                       {3.0 * (g.p3x - g.p2x) / g.duration_us,
                        3.0 * (g.p3y - g.p2y) / g.duration_us});
    }
    for (auto it = ring.rbegin(); it != ring.rend(); ++it)
      if (double(it->tUs) <= t) {
        const Sample q = evaluate(it->p0, it->segment, float(t - double(it->tUs)));
        return brakeRest({q.x, q.y}, {q.vx, q.vy});
      }
    return ring.front().p0;
  }

  Point16 underrunRest(int e, uint32_t seq) {
    std::scoped_lock lk(s.ringMtx_);
    for (auto it = s.ring_[e].rbegin(); it != s.ring_[e].rend(); ++it)
      if (it->seq == seq) {
        const Segment &g = it->segment;
        return brakeRest({double(g.p3x), double(g.p3y)},
                         {3.0 * (g.p3x - g.p2x) / g.duration_us,
                          3.0 * (g.p3y - g.p2y) / g.duration_us});
      }
    return lanes[e].lane->tail().p;
  }

  void markResync(int e, const std::string &why, std::optional<Point16> estimate = {}) {
    LaneCtl &l = lanes[e];
    if (!l.resync)
      VERBOSE("Motion lane %d resync: %s", e, why.c_str());
    l.resync = true;
    l.resyncSinceNs = hostNow();
    l.outbox.clear();
    l.snapshot.reset();
    l.prefix.reset();
    l.rest.reset();
    l.estimate = estimate ? *estimate : estimateAt(e, now());
    stateWanted = true;
  }

  void onState(const Packet::State &st, int64_t received, bool pushed) {
    state = st;
    lastStateNs = received;
    enabled = st.enabled != 0;
    if (!enabled)
      sawDisabled = true;
    for (int e = 0; e < 2; e++) {
      LaneCtl &l = lanes[e];
      l.playing = st.lanes[e].playing_seq;
      l.braking = st.lanes[e].flags & Packet::LANE_BRAKING;
      if (!l.inFlight) {
        l.tail = st.lanes[e].tail_seq;
        l.free = st.lanes[e].free;
      }
      if (const auto pose = tailPose(st.lanes[e]); pose && !l.inFlight)
        l.rest = pose;
      if (!enabled && !l.resync)
        markResync(e, "controller disabled", Point16{});
    }
    {
      std::scoped_lock lk(s.metricsMtx_);
      Metrics &m = s.metrics_;
      m.enabled = enabled;
      m.maxLoopGapUs = std::max(m.maxLoopGapUs, st.max_loop_gap_us);
      m.tickJitterUs = std::max(m.tickJitterUs, st.tick_jitter_us);
      m.maxLateWriteUs = std::max(m.maxLateWriteUs, st.max_late_write_us);
    }
    if (pushed)
      fault("disarm", -1, "controller disarmed itself", st.disarm);
  }

  void pollState(int64_t host) {
    if (stateInFlight || hostStale)
      return;
    const bool due = host - lastStateSentNs >= STATE_PERIOD_NS ||
                     (stateWanted && host - lastStateSentNs >= STATE_RETRY_NS);
    if (!due)
      return;
    stateInFlight = true;
    stateWanted = false;
    lastStateSentNs = host;
    auto inbox = s.inbox_;
    s.link_->request(Protocol::GET, Protocol::STATE, nullptr, 0,
                     [inbox, host](Controller::Response &&r) {
                       const int64_t received = hostNow();
                       inbox->post([r = std::move(r), host, received](Planner &p) {
                         p.stateInFlight = false;
                         p.count(&Metrics::statePackets);
                         if (!r.ok() || r.payload.size() != sizeof(Packet::State))
                           return;
                         Packet::State st;
                         std::memcpy(&st, r.payload.data(), sizeof st);
                         p.s.clock_.add(host, received, st.now);
                         p.onState(st, received, false);
                       });
                     });
  }

  void onFault(const Packet::Fault &f, int64_t received) {
    FaultRecord rec;
    rec.source = FaultRecord::Source::Controller;
    rec.kind = faultName(f.kind);
    rec.lane = f.lane < Packet::LANES ? f.lane : -1;
    rec.count = f.count;
    rec.atUs = f.at;
    rec.atNs = s.clock_.toHost(double(f.at));
    rec.seq = f.seq;
    rec.value = f.value;
    publish(rec);
    using K = Packet::FaultKind;
    switch (K(f.kind)) {
    case K::Underrun:
      count(&Metrics::underruns);
      if (rec.lane >= 0)
        markResync(rec.lane, "underrun", underrunRest(rec.lane, f.seq));
      break;
    case K::LateSplice:
      if (rec.lane >= 0)
        markResync(rec.lane, "late splice");
      break;
    case K::RefusedWrite:
    case K::LateTick:
    case K::Guard:
      for (int e = 0; e < 2; e++)
        markResync(e, rec.kind);
      break;
    default:
      break;
    }
    (void)received;
  }

  // ---- planning -------------------------------------------------------------

  bool anyInFlight() const {
    return lanes[0].inFlight || lanes[1].inFlight;
  }

  bool anyHead() const {
    return lanes[0].headInFlight || lanes[1].headInFlight;
  }

  void service() {
    const int64_t host = hostNow();
    if (!started)
      return;
    hostGate(host);
    pollState(host);
    if (halting || hostStale)
      return;
    const double n = now();
    for (int e = 0; e < 2; e++) {
      LaneCtl &l = lanes[e];
      if (n > RETIRE_US)
        l.lane->retire(uint64_t(n) - RETIRE_US);
      while (l.refs.size() > 1 && l.refs[1].fromUs + REF_KEEP_US < uint64_t(n))
        l.refs.pop_front();
    }
    retireTriggers(n);
    const bool resyncing = (lanes[0].resync && active(0)) || (lanes[1].resync && active(1));
    if (resyncing)
      restart(host);
    else if ((lanes[0].replan || lanes[1].replan) && !anyInFlight())
      replan();
    else if (!lanes[0].replan && !lanes[1].replan)
      topUp();
    flush();
    syncTriggers();
    sampleDepth(n);
  }

  void restart(int64_t host) {
    if (anyInFlight() || triggerInFlight)
      return;
    for (int e = 0; e < 2; e++) {
      const LaneCtl &l = lanes[e];
      if (!l.resync || !active(e))
        continue;
      if (lastStateNs <= l.resyncSinceNs || !state || !enabled || l.braking ||
          l.playing != l.tail) {
        stateWanted = true;
        return;
      }
    }
    const double n = now();
    for (int e = 0; e < 2; e++) {
      LaneCtl &l = lanes[e];
      if (!l.resync || !active(e))
        continue;
      const uint64_t t0 = uint64_t(std::ceil(n)) + leadUs;
      const bool exact = l.rest.has_value() || sawDisabled;
      const Point16 pose = l.rest ? *l.rest : sawDisabled ? Point16{} : l.estimate;
      l.lane = std::make_unique<Lane>(config(e));
      if (exact) {
        l.lane->reset(pose, t0, l.tail);
      } else {
        const uint32_t settle = std::min<uint32_t>(s.options_.settleUs, UINT16_MAX);
        Segment hold{uint16_t(settle), pose.x, pose.y, pose.x, pose.y, pose.x, pose.y};
        l.prefix = Prefix{l.tail, t0, pose, {hold}};
        l.lane->reset(pose, t0 + settle, l.tail + 1);
      }
      l.resync = false;
      l.recalibrate = false;
      l.refusals = 0;
      count(&Metrics::restarts);
    }
    sawDisabled = false;
    rebuildTour();
    for (auto &l : lanes)
      l.replan = l.reapply = true;
    (void)host;
    replan();
  }

  Reference prepare(const LaneCtl &l, Fault &f) const {
    Reference ref = referenceOf(l.program);
    f = l.program.fastestPeriodUs ? l.lane->fastest(ref, *l.program.fastestPeriodUs) : Fault::None;
    return ref;
  }

  void apply(int e, uint64_t at) {
    LaneCtl &l = lanes[e];
    Fault f = Fault::None;
    Reference ref = l.prepared ? *l.prepared : prepare(l, f);
    l.prepared.reset();
    if (f != Fault::None)
      l.lane->hold(at);
    else
      f = l.program.kind == Program::Kind::Idle ? (l.lane->hold(at), Fault::None)
                                                : l.lane->follow(ref, at);
    if (f != Fault::None)
      fault("plan", e, "program refused by the planner", int32_t(f));
    l.refs.push_back({at, ref, updateOf(l.program.aim)});
  }

  void recalibrate(int e, uint64_t at) {
    LaneCtl &l = lanes[e];
    l.lane->hold(at);
    l.lane->extend(l.lane->landing(double(at)) + 1000);
    Replacement braked = l.lane->take();
    const Tail tail = l.lane->tail();
    auto fresh = std::make_unique<Lane>(config(e));
    fresh->reset(tail.p, tail.t_us, tail.next_seq);
    l.lane = std::move(fresh);
    if (!braked.segments.empty()) {
      if (l.prefix) {
        l.prefix->segments.insert(l.prefix->segments.end(), braked.segments.begin(),
                                  braked.segments.end());
      } else {
        l.prefix = Prefix{braked.first_seq, braked.t_start_us, braked.p0,
                          std::move(braked.segments)};
      }
    }
    l.recalibrate = false;
  }

  std::vector<Visit> rotatedVisits() const {
    std::vector<Visit> out;
    const size_t n = visitTable.size();
    const size_t count = repeat ? n : (rotation < n ? n - rotation : 0);
    for (size_t k = 0; k < count; k++) {
      const size_t i = (rotation + k) % n;
      const VisitRequest &v = visitTable[i];
      Visit visit;
      visit.id = uint32_t(i);
      visit.ref = {targetOf(v.aim), v.shape, anchorUs(v.phaseAnchorNs)};
      visit.eyes = v.eyes;
      visit.settle_us = v.settleUs;
      visit.dwell_us = v.dwellUs;
      out.push_back(visit);
    }
    return out;
  }

  void restartTour(uint64_t at) {
    const uint64_t cut = at + calibration.lagUs;
    std::optional<size_t> last;
    std::vector<Trigger> kept;
    for (Trigger &t : triggerPlan) {
      const bool tourOwned = t.origin == ExposureRecord::Origin::Visit;
      if (tourOwned && t.openUs >= cut)
        continue;
      if (tourOwned && t.visitGen == visitGen)
        last = t.visitIndex;
      kept.push_back(std::move(t));
    }
    triggerPlan = std::move(kept);
    if (last && !visitTable.empty())
      rotation = repeat ? (*last + 1) % visitTable.size() : *last + 1;
    for (int e = 0; e < 2; e++)
      for (const Track &t : lanes[e].retracks)
        lanes[e].lane->retrack(t, at);
    const Fault f = tour->start(rotatedVisits(), repeat, at);
    if (f != Fault::None)
      fault("plan", -1, "visits refused by the planner", int32_t(f));
  }

  void replan() {
    for (LaneCtl &l : lanes)
      if (l.replan && l.reapply && !touring && !l.recalibrate && l.program.fastestPeriodUs) {
        Fault f;
        Reference ref = prepare(l, f);
        if (f == Fault::None)
          l.prepared = ref;
      }
    const double n = now();
    const uint32_t lead = leadUs + uint32_t(planCostUs);
    bool affected[2] = {lanes[0].replan || touring, lanes[1].replan || touring};
    uint64_t at[2] = {0, 0};
    for (int e = 0; e < 2; e++) {
      if (!affected[e])
        continue;
      LaneCtl &l = lanes[e];
      l.snapshot = std::make_unique<Lane>(*l.lane);
      if (l.lane->splice(uint64_t(n), lead, at[e]) != Fault::None) {
        markResync(e, "splice behind playback");
        affected[e] = false;
      }
    }
    for (int e = 0; e < 2; e++)
      if (affected[e] && lanes[e].recalibrate) {
        recalibrate(e, at[e]);
        rebuildTour();
        at[e] = lanes[e].lane->tail().t_us;
      }
    if (touring) {
      restartTour(std::max(at[0], at[1]));
    } else {
      for (int e = 0; e < 2; e++) {
        if (!affected[e])
          continue;
        LaneCtl &l = lanes[e];
        if (l.reapply)
          apply(e, at[e]);
        for (const Track &t : l.retracks) {
          l.lane->retrack(t, at[e]);
          l.refs.push_back({at[e], {Target::tracked(t)}, tracks.count(t.id) ? tracks[t.id].update : 0});
        }
      }
    }
    extend(n, std::max(at[0], at[1]) + HEAD_HORIZON_US);
    for (int e = 0; e < 2; e++) {
      LaneCtl &l = lanes[e];
      l.replan = l.reapply = false;
      l.retracks.clear();
      l.prepared.reset();
      if (affected[e])
        enqueue(e, l.lane->take(), true);
    }
    planCostUs = std::max(now() - n, planCostUs * 0.75);
    count(&Metrics::replans);
  }

  void extend(double n, std::optional<uint64_t> until = {}) {
    if (touring) {
      const Fault f = tour->extend(until.value_or(uint64_t(n) + s.options_.trackedDepthUs));
      noteFault(-1, f);
      for (const Exposure &x : tour->take())
        planExposure(x);
      return;
    }
    for (int e = 0; e < 2; e++) {
      Lane &lane = *lanes[e].lane;
      if (lanes[e].resync || (!active(e) && !lane.tail().join.moving()))
        continue;
      noteFault(e, lane.extend(until.value_or(uint64_t(n) + depth(e))));
    }
  }

  void noteFault(int e, Fault f) {
    Fault &last = planFault[e + 1];
    if (f != Fault::None && f != last)
      fault("plan", e, "the planner braked a lane", int32_t(f));
    last = f;
  }

  void topUp() {
    if (anyHead())
      return;
    const double n = now();
    bool due = false;
    for (int e = 0; e < 2; e++) {
      const LaneCtl &l = lanes[e];
      if (l.resync || (!active(e) && !l.lane->tail().join.moving()))
        continue;
      const double refill = depth(e) / 4.0;
      if (double(l.lane->tail().t_us) < n + depth(e) - refill)
        due = true;
    }
    if (!due)
      return;
    extend(n);
    for (int e = 0; e < 2; e++)
      if (!lanes[e].resync)
        enqueue(e, lanes[e].lane->take(), false);
  }

  void enqueue(int e, Replacement r, bool head) {
    LaneCtl &l = lanes[e];
    if (l.prefix) {
      Prefix prefix = std::move(*l.prefix);
      l.prefix.reset();
      prefix.segments.insert(prefix.segments.end(), r.segments.begin(), r.segments.end());
      r = {prefix.firstSeq, prefix.tStart, prefix.p0, std::move(prefix.segments)};
      head = true;
    }
    if (r.segments.empty()) {
      if (head)
        l.snapshot.reset();
      return;
    }
    uint32_t seq = r.first_seq;
    uint64_t t = r.t_start_us;
    Point16 p0 = r.p0;
    for (size_t i = 0; i < r.segments.size(); i += L::SEGMENTS_PER_PACKET) {
      const size_t end = std::min(r.segments.size(), i + L::SEGMENTS_PER_PACKET);
      Outgoing out{seq, t, p0, {r.segments.begin() + i, r.segments.begin() + end}, head && i == 0};
      for (const Segment &g : out.segments) {
        t += g.duration_us;
        p0 = g.p3();
      }
      seq += uint32_t(out.segments.size());
      l.outbox.push_back(std::move(out));
    }
  }

  void flush() {
    for (int e = 0; e < 2; e++) {
      LaneCtl &l = lanes[e];
      while (!l.outbox.empty() && !l.headInFlight && !l.resync) {
        Outgoing &out = l.outbox.front();
        if (out.head && l.inFlight)
          break;
        if (out.segments.size() > l.free)
          break;
        send(e, std::move(out));
        l.outbox.pop_front();
      }
    }
  }

  void send(int e, Outgoing out) {
    LaneCtl &l = lanes[e];
    Packet::SegmentsHeader head{};
    head.lane = uint8_t(e);
    head.count = uint8_t(out.segments.size());
    head.first_seq = out.firstSeq;
    head.t_start = out.tStart;
    static_assert(sizeof(Packet::Segment) == sizeof(Segment));
    l.inFlight++;
    l.free -= std::min<uint32_t>(l.free, head.count);
    if (out.head)
      l.headInFlight = true;
    const int64_t sent = hostNow();
    auto inbox = s.inbox_;
    auto packet = std::make_shared<Outgoing>(std::move(out));
    s.link_->segments(
        head, reinterpret_cast<const Packet::Segment *>(packet->segments.data()),
        [inbox, e, packet, sent](Controller::Result<Packet::SegmentsAck> &&r) {
          const int64_t received = hostNow();
          inbox->post([r = std::move(r), e, packet, sent, received](Planner &p) {
            p.onSegments(e, *packet, r, sent, received);
          });
        });
    std::scoped_lock lk(s.metricsMtx_);
    s.metrics_.segmentPackets++;
    s.metrics_.segments += head.count;
  }

  void onSegments(int e, const Outgoing &out, const Controller::Result<Packet::SegmentsAck> &r,
                  int64_t sent, int64_t received) {
    LaneCtl &l = lanes[e];
    l.inFlight--;
    if (out.head)
      l.headInFlight = false;
    if (r.ok()) {
      s.clock_.add(sent, received, r.ack.now);
      record(e, out);
      l.playing = r.ack.playing_seq;
      l.tail = r.ack.tail_seq;
      if (!l.inFlight)
        l.free = r.ack.free;
      l.refusals = 0;
      if (out.head) {
        l.snapshot.reset();
        leadUs = s.options_.leadUs;
      }
      return;
    }
    if (l.resync)
      return;
    const Controller::Response &res = r.response;
    if (res.failure != Failure::Rejected) {
      markResync(e, refusal(res));
      return;
    }
    if (out.head && res.status == Status::Late && l.snapshot && leadUs < MAX_LEAD_US) {
      l.lane = std::move(l.snapshot);
      l.outbox.clear();
      rebuildTour();
      leadUs = std::min(leadUs * 2, MAX_LEAD_US);
      count(&Metrics::lateRetries);
      for (int k = 0; k < 2; k++)
        if (k == e || touring)
          lanes[k].replan = lanes[k].reapply = true;
      return;
    }
    if (++l.refusals > 3)
      l.program = {};
    if (res.status != Status::Late && res.status != Status::Busy &&
        res.status != Status::Disabled && res.status != Status::Gap)
      fault("refused", e, refusal(res), int32_t(res.status), out.firstSeq);
    markResync(e, refusal(res));
  }

  void record(int e, const Outgoing &out) {
    std::scoped_lock lk(s.ringMtx_);
    auto &ring = s.ring_[e];
    while (!ring.empty() && ring.back().seq >= out.firstSeq)
      ring.pop_back();
    uint64_t t = out.tStart;
    Point16 p0 = out.p0;
    uint32_t seq = out.firstSeq;
    for (const Segment &g : out.segments) {
      ring.push_back({seq++, t, p0, g});
      t += g.duration_us;
      p0 = g.p3();
    }
    while (!ring.empty() && ring.front().tUs + RING_KEEP_US < t)
      ring.pop_front();
  }

  void sampleDepth(double n) {
    std::scoped_lock lk(s.metricsMtx_);
    for (int e = 0; e < 2; e++) {
      LaneCtl &l = lanes[e];
      LaneMetrics &m = s.metrics_.lanes[e];
      double end = 0;
      {
        std::scoped_lock rk(s.ringMtx_);
        const auto &ring = s.ring_[e];
        if (!ring.empty())
          end = double(ring.back().tUs + ring.back().segment.duration_us);
      }
      m.depthUs = std::max(0.0, end - n);
      const bool streaming = active(e) && !l.resync && end > n;
      if (streaming)
        m.minDepthUs = m.minDepthUs < 0 ? m.depthUs : std::min(m.minDepthUs, m.depthUs);
      m.state = l.resync ? (active(e) ? "restarting" : "idle")
                         : streaming ? "streaming" : "idle";
      m.playingSeq = l.playing;
      m.tailSeq = l.tail;
      m.free = l.free;
      m.inFlight = l.inFlight;
    }
    s.metrics_.streaming = active(0) || active(1);
    s.metrics_.triggersQueued = uint32_t(triggerQueue.size());
  }

  // ---- triggers -------------------------------------------------------------

  void planExposure(const Exposure &x) {
    if (x.visit_id >= visitTable.size())
      return;
    const VisitRequest &v = visitTable[x.visit_id];
    if (x.window.close_us <= x.window.open_us)
      return;
    Trigger t;
    t.key = nextKey++;
    t.openUs = x.window.open_us;
    t.pulseUs = uint32_t(x.window.close_us - x.window.open_us);
    t.cameras = v.cameras ? v.cameras : camerasOf(x.eyes);
    t.origin = ExposureRecord::Origin::Visit;
    t.visitId = v.id;
    t.visitIndex = x.visit_id;
    t.visitGen = visitGen;
    t.calibrationId = calibration.id;
    t.lagUs = calibration.lagUs;
    const Reference ref{targetOf(v.aim), v.shape, anchorUs(v.phaseAnchorNs)};
    for (int e = 0; e < 2; e++)
      if (x.eyes & (1 << e)) {
        t.hasRef[e] = true;
        t.ref[e] = ref;
        t.update[e] = updateOf(v.aim);
      }
    insertTrigger(std::move(t));
  }

  void retireTriggers(double n) {
    while (!triggerQueue.empty() && double(triggerQueue.front().openUs) + 500 < n) {
      fired[queueBase] = std::move(triggerQueue.front());
      triggerQueue.pop_front();
      queueBase++;
    }
    for (auto it = triggerPlan.begin(); it != triggerPlan.end();) {
      if (double(it->openUs) + 500 < n) {
        const uint64_t key = it->key;
        const bool queued = std::any_of(fired.begin(), fired.end(),
                                        [&](const auto &f) { return f.second.key == key; });
        if (!queued)
          failLocally(*it, Status::Late);
        it = triggerPlan.erase(it);
      } else {
        ++it;
      }
    }
    for (auto it = fired.begin(); it != fired.end();)
      it = double(it->second.openUs) + TRIGGER_KEEP_US < n ? fired.erase(it) : std::next(it);
  }

  void syncTriggers() {
    if (triggerInFlight || halting)
      return;
    const double n = now();
    size_t frozen = 0;
    while (frozen < triggerQueue.size() &&
           double(triggerQueue[frozen].openUs) < n + leadUs + TRIGGER_FREEZE_US)
      frozen++;
    std::vector<const Trigger *> desired;
    for (size_t i = 0; i < frozen; i++)
      desired.push_back(&triggerQueue[i]);
    const uint64_t floor = frozen ? triggerQueue[frozen - 1].openUs : 0;
    std::vector<uint64_t> late;
    for (const Trigger &t : triggerPlan) {
      if (std::any_of(triggerQueue.begin(), triggerQueue.begin() + long(frozen),
                      [&](const Trigger &q) { return q.key == t.key; }))
        continue;
      if (frozen && t.openUs <= floor)
        late.push_back(t.key);
      else
        desired.push_back(&t);
    }
    size_t i = frozen;
    while (i < desired.size() && i < triggerQueue.size() && desired[i]->key == triggerQueue[i].key)
      i++;
    if (i < desired.size()) {
      const size_t count = std::min<size_t>(desired.size() - i, L::TRIGGERS_PER_PACKET);
      std::vector<Trigger> chunk;
      std::vector<Packet::Trigger> items;
      for (size_t k = 0; k < count; k++) {
        chunk.push_back(*desired[i + k]);
        items.push_back({chunk.back().openUs, chunk.back().pulseUs, chunk.back().cameras});
      }
      sendTriggers(queueBase + uint32_t(i), std::move(chunk), std::move(items));
    }
    for (uint64_t key : late)
      for (auto it = triggerPlan.begin(); it != triggerPlan.end(); ++it)
        if (it->key == key) {
          failLocally(*it, Status::Late);
          triggerPlan.erase(it);
          break;
        }
  }

  void sendTriggers(uint32_t firstId, std::vector<Trigger> chunk,
                    std::vector<Packet::Trigger> items) {
    Packet::TriggersHeader head{};
    head.count = uint8_t(items.size());
    head.first_id = firstId;
    triggerInFlight = true;
    const int64_t sent = hostNow();
    auto inbox = s.inbox_;
    auto payload = std::make_shared<std::vector<Packet::Trigger>>(std::move(items));
    auto entries = std::make_shared<std::vector<Trigger>>(std::move(chunk));
    s.link_->triggers(head, payload->data(),
                      [inbox, payload, entries, firstId, sent](
                          Controller::Result<Packet::TriggersAck> &&r) {
                        const int64_t received = hostNow();
                        inbox->post([r = std::move(r), entries, firstId, sent,
                                     received](Planner &p) {
                          p.onTriggers(firstId, *entries, r, sent, received);
                        });
                      });
    count(&Metrics::triggerPackets);
  }

  void onTriggers(uint32_t firstId, const std::vector<Trigger> &chunk,
                  const Controller::Result<Packet::TriggersAck> &r, int64_t sent,
                  int64_t received) {
    triggerInFlight = false;
    if (r.ok()) {
      s.clock_.add(sent, received, r.ack.now);
      if (firstId < queueBase)
        return;
      triggerQueue.resize(std::min<size_t>(triggerQueue.size(), firstId - queueBase));
      triggerQueue.insert(triggerQueue.end(), chunk.begin(), chunk.end());
      if (r.ack.tail_id >= triggerQueue.size())
        queueBase = r.ack.tail_id - uint32_t(triggerQueue.size());
      return;
    }
    const Status status =
        r.response.failure == Failure::Rejected ? r.response.status : Status::Cancelled;
    for (const Trigger &t : chunk)
      for (auto it = triggerPlan.begin(); it != triggerPlan.end(); ++it)
        if (it->key == t.key) {
          failLocally(*it, status);
          triggerPlan.erase(it);
          break;
        }
    if (status == Status::Gap || (status == Status::Late && firstId >= queueBase))
      fault("triggers", -1, refusal(r.response), int32_t(status), firstId);
  }

  // ---- exposure records -----------------------------------------------------

  void failLocally(const Trigger &t, Status status) {
    Packet::Exposure x{};
    x.cameras = t.cameras;
    x.status = uint8_t(status);
    publishExposure(t, x, false);
  }

  void onExposure(const Packet::Exposure &x) {
    Trigger t;
    if (auto it = fired.find(x.id); it != fired.end()) {
      t = std::move(it->second);
      fired.erase(it);
    } else if (x.id >= queueBase && x.id - queueBase < triggerQueue.size()) {
      t = triggerQueue[x.id - queueBase];
    } else {
      return;
    }
    publishExposure(t, x, true);
  }

  void publishExposure(const Trigger &t, const Packet::Exposure &x, bool reported) {
    ExposureRecord rec;
    rec.id = reported ? x.id : 0;
    rec.frameId = x.frame_id;
    rec.cameras = t.cameras;
    rec.status = Status(x.status);
    rec.triggerUs = x.t_trigger;
    rec.releaseUs = x.t_release;
    rec.triggerNs = x.t_trigger ? s.clock_.toHost(double(x.t_trigger)) : 0;
    rec.releaseNs = x.t_release ? s.clock_.toHost(double(x.t_release)) : 0;
    rec.plannedOpenUs = t.openUs;
    rec.pulseUs = t.pulseUs;
    rec.maxLateWriteUs = x.max_late_write_us;
    rec.origin = t.origin;
    rec.visitId = t.visitId;
    rec.requestId = t.requestId;
    rec.calibrationId = t.calibrationId;
    rec.lagUs = t.lagUs;
    const uint8_t eyes = eyesOf(t.cameras);
    for (int e = 0; e < 2; e++) {
      if (!(eyes & (1 << e)))
        continue;
      const Packet::EyeStrobe &strobe = x.eyes[e];
      EyeExposure &eye = rec.eyes[e];
      eye.present = true;
      eye.riseUs = strobe.strobe_rise;
      eye.fallUs = strobe.strobe_fall;
      eye.riseNs = strobe.strobe_rise ? s.clock_.toHost(double(strobe.strobe_rise)) : 0;
      eye.fallNs = strobe.strobe_fall ? s.clock_.toHost(double(strobe.strobe_fall)) : 0;
      eye.seqAtRise = strobe.seq_at_rise;
      eye.seqAtFall = strobe.seq_at_fall;
      eye.atRise = {strobe.x_rise, strobe.y_rise};
      eye.atFall = {strobe.x_fall, strobe.y_fall};
      const uint64_t open = strobe.strobe_rise ? strobe.strobe_rise
                            : x.t_trigger      ? x.t_trigger
                                               : t.openUs;
      const uint64_t close = strobe.strobe_fall ? strobe.strobe_fall
                             : x.t_release      ? x.t_release
                                                : t.openUs + t.pulseUs;
      const uint64_t from = open - std::min<uint64_t>(open, t.lagUs);
      {
        std::scoped_lock lk(s.ringMtx_);
        for (const SentSegment &g : s.ring_[e])
          if (g.tUs + g.segment.duration_us > from && g.tUs <= close)
            eye.segments.push_back(g);
      }
      const double mid = (double(open) + double(close)) / 2 - t.lagUs;
      std::optional<Reference> ref;
      uint64_t update = t.update[e];
      if (t.hasRef[e]) {
        ref = t.ref[e];
      } else {
        for (const RefEntry &r : lanes[e].refs)
          if (double(r.fromUs) <= mid) {
            ref = r.ref;
            update = r.update;
          }
      }
      if (update)
        eye.trackUpdates.push_back(update);
      for (const RefEntry &r : lanes[e].refs)
        if (r.update && r.fromUs > from && r.fromUs <= close &&
            std::find(eye.trackUpdates.begin(), eye.trackUpdates.end(), r.update) ==
                eye.trackUpdates.end())
          eye.trackUpdates.push_back(r.update);
      if (ref) {
        const Lane &lane = *lanes[e].lane;
        eye.intended = true;
        eye.intendedVolts = dToVolts(lane.reference(*ref, mid));
        eye.intendedAngle = lane.config().model.angle(eye.intendedVolts);
      }
    }
    count(&Metrics::exposures);
    s.exposures_->emit(rec);
  }

  // ---- faults, host gate, metrics -------------------------------------------

  void fault(const std::string &kind, int lane, const std::string &detail,
             int32_t value = 0, uint32_t seq = 0) {
    FaultRecord rec;
    rec.kind = kind;
    rec.lane = lane;
    rec.detail = detail;
    rec.value = value;
    rec.seq = seq;
    rec.atNs = hostNow();
    rec.atUs = s.clock_.valid() ? uint64_t(std::max(0.0, now())) : 0;
    publish(rec);
  }

  void publish(const FaultRecord &rec) {
    count(&Metrics::faults);
    s.faults_->emit(rec);
  }

  void count(uint64_t Metrics::*field) {
    std::scoped_lock lk(s.metricsMtx_);
    (s.metrics_.*field)++;
  }

  void hostGate(int64_t host) {
    std::function<void()> probe;
    {
      std::scoped_lock lk(s.probeMtx_);
      probe = s.probe_;
    }
    if (!probe)
      return;
    if (host - lastProbeNs >= HOST_PROBE_NS) {
      lastProbeNs = host;
      probe();
    }
    const bool stale = host - s.hostAliveNs_.load() > HOST_STALE_NS;
    if (stale && !hostStale) {
      hostStale = true;
      fault("hostStale", -1, "host unresponsive; motion halted");
      halt();
    } else if (!stale && hostStale) {
      hostStale = false;
    }
    std::scoped_lock lk(s.metricsMtx_);
    s.metrics_.hostAlive = !hostStale;
  }
};

// ---- Stream -------------------------------------------------------------------

Stream::Stream(Controller::Link::Ptr link, Options options)
    : link_(std::move(link)), options_(options), inbox_(std::make_shared<Inbox>()),
      hostAliveNs_(hostNow()) {
  if (!link_)
    throw std::invalid_argument("Motion needs an open controller link");
  planner_ = std::make_unique<Planner>(*this);
  meter_ = std::make_unique<Meter::ThreadMeter>(
      "motion", std::vector<std::string>{"input"},
      std::vector<std::string>{"segments", "triggers"}, hostNow() / 1'000'000);
  auto inbox = inbox_;
  exposureSub_ = link_->onExposure([inbox](const Packet::Exposure &x) {
    inbox->post([x](Planner &p) { p.onExposure(x); });
  });
  faultSub_ = link_->onFault([inbox](const Packet::Fault &f) {
    const int64_t received = hostNow();
    inbox->post([f, received](Planner &p) { p.onFault(f, received); });
  });
  stateSub_ = link_->onState([inbox](const Packet::State &st) {
    const int64_t received = hostNow();
    inbox->post([st, received](Planner &p) { p.onState(st, received, true); });
  });
  closedSub_ = link_->onClosed([inbox](const std::string &reason) {
    inbox->post([reason](Planner &p) {
      p.fault("closed", -1, reason);
      for (auto &l : p.lanes)
        l.program = {};
      p.touring = false;
    });
  });
  thread_ = std::thread(&Stream::run, this);
}

Stream::~Stream() { close(); }

void Stream::post(std::function<void(Planner &)> command) {
  inbox_->post(std::move(command));
}

void Stream::run() {
  raisePriority();
  planner_->sendHalt();
  for (;;) {
    std::deque<std::function<void(Planner &)>> batch;
    bool stopping;
    {
      std::unique_lock lk(inbox_->mtx);
      if (inbox_->queue.empty() && !inbox_->stopping)
        inbox_->cv.wait_for(lk, std::chrono::microseconds(LOOP_PERIOD_US));
      batch.swap(inbox_->queue);
      stopping = inbox_->stopping;
    }
    if (stopping)
      break;
    const int64_t begin = hostNow();
    meter_->begin(begin / 1'000'000);
    for (auto &command : batch)
      command(*planner_);
    if (const uint32_t ms = stall_.exchange(0))
      std::this_thread::sleep_for(std::chrono::milliseconds(ms));
    const uint64_t packets = metrics_.segmentPackets;
    planner_->service();
    const int64_t end = hostNow();
    if (metrics_.segmentPackets != packets)
      meter_->emit("segments", end / 1'000'000);
    meter_->end(end / 1'000'000);
  }
  auto done = std::make_shared<std::promise<void>>();
  auto finished = done->get_future();
  link_->halt([done](Controller::Result<Packet::HaltAck> &&) { done->set_value(); });
  finished.wait_for(std::chrono::milliseconds(HALT_WAIT_MS));
}

void Stream::close() {
  std::scoped_lock lk(closeMtx_);
  if (closed_)
    return;
  closed_ = true;
  {
    std::scoped_lock ik(inbox_->mtx);
    inbox_->stopping = true;
  }
  inbox_->cv.notify_all();
  if (thread_.joinable()) {
    if (thread_.get_id() == std::this_thread::get_id()) {
      ERROR("Motion stream closed from its own thread");
      thread_.detach();
    } else {
      thread_.join();
    }
  }
  exposureSub_.cancel();
  faultSub_.cancel();
  stateSub_.cancel();
  closedSub_.cancel();
  {
    std::scoped_lock ik(inbox_->mtx);
    inbox_->closed = true;
    inbox_->queue.clear();
  }
  std::scoped_lock pk(probeMtx_);
  probe_ = nullptr;
}

void Stream::setCalibration(CalibrationInput calibration) {
  meter_->ingest("input", hostNow() / 1'000'000);
  post([c = std::move(calibration)](Planner &p) mutable { p.setCalibration(std::move(c)); });
}

uint64_t Stream::setTrack(uint32_t id, const TrackInput &track) {
  const uint64_t update = nextTrackUpdate_++;
  post([id, track, update](Planner &p) { p.setTrack(id, track, update); });
  return update;
}

void Stream::dropTrack(uint32_t id) {
  post([id](Planner &p) { p.tracks.erase(id); });
}

void Stream::follow(uint8_t eyes, const Aim (&aim)[2]) {
  Program programs[2];
  for (int e = 0; e < 2; e++) {
    programs[e].kind = Program::Kind::Follow;
    programs[e].aim = aim[e];
  }
  scan(eyes, programs);
}

void Stream::scan(uint8_t eyes, const Program (&programs)[2]) {
  std::array<Program, 2> copy{programs[0], programs[1]};
  post([eyes, copy](Planner &p) {
    const Program both[2] = {copy[0], copy[1]};
    p.setPrograms(eyes, both);
  });
}

void Stream::visits(std::vector<VisitRequest> list, bool repeat) {
  post([list = std::move(list), repeat](Planner &p) mutable {
    p.setVisits(std::move(list), repeat);
  });
}

uint64_t Stream::expose(const ExposeRequest &request) {
  const uint64_t id = nextRequest_++;
  post([request, id](Planner &p) { p.expose(request, id); });
  return id;
}

void Stream::halt() {
  post([](Planner &p) { p.halt(); });
}

std::optional<PoseAt> Stream::poseAt(int64_t hostNs) const {
  if (!clock_.valid())
    return std::nullopt;
  PoseAt out;
  out.controllerUs = clock_.toController(hostNs);
  const double t = out.controllerUs;
  std::scoped_lock lk(ringMtx_);
  for (int e = 0; e < 2; e++) {
    const auto &ring = ring_[e];
    if (ring.empty() || t < double(ring.front().tUs))
      continue;
    const SentSegment &last = ring.back();
    EyePose &pose = out.eyes[e];
    pose.valid = true;
    if (t >= double(last.tUs) + last.segment.duration_us) {
      pose.held = true;
      pose.d = {double(last.segment.p3x), double(last.segment.p3y)};
      continue;
    }
    auto it = std::upper_bound(ring.begin(), ring.end(), t,
                               [](double v, const SentSegment &g) { return v < double(g.tUs); });
    const SentSegment &g = *std::prev(it);
    const Sample q = evaluate(g.p0, g.segment, float(t - double(g.tUs)));
    pose.d = {q.x, q.y};
    pose.rate = {q.vx, q.vy};
  }
  return out;
}

Metrics Stream::probe() const {
  Metrics out;
  {
    std::scoped_lock lk(metricsMtx_);
    out = metrics_;
    auto &m = const_cast<Metrics &>(metrics_);
    m.maxLoopGapUs = m.tickJitterUs = m.maxLateWriteUs = 0;
    for (auto &l : m.lanes)
      l.minDepthUs = -1;
  }
  out.loop = meter_->probe(hostNow() / 1'000'000);
  out.clock = clock_.summary();
  return out;
}

Controller::Listeners<ExposureRecord>::Subscription
Stream::onExposure(Controller::Listeners<ExposureRecord>::Handler handler) {
  return Controller::Listeners<ExposureRecord>::add(exposures_, std::move(handler));
}

Controller::Listeners<FaultRecord>::Subscription
Stream::onFault(Controller::Listeners<FaultRecord>::Handler handler) {
  return Controller::Listeners<FaultRecord>::add(faults_, std::move(handler));
}

void Stream::setHostProbe(std::function<void()> probe) {
  std::scoped_lock lk(probeMtx_);
  probe_ = std::move(probe);
  hostAliveNs_ = hostNow();
}

void Stream::hostAlive() { hostAliveNs_ = hostNow(); }

void Stream::stall(uint32_t ms) { stall_ = ms; }

} // namespace Motion
