// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include "MotionPlanner.h"

#include <algorithm>
#include <cmath>
#include <future>
#include <thread>

#if defined(__APPLE__)
#include <pthread.h>
#include <sys/qos.h>
#elif defined(_WIN32)
#include <windows.h>
#else
#include <pthread.h>
#include <sched.h>
#endif

#include "utils/debug.h"
#include "utils/thread.h"

namespace Motion {

namespace {

constexpr int64_t LOOP_PERIOD_US = 1000;
constexpr int64_t HALT_WAIT_MS = 200;
// The longest stall the queues are kept to outlast.
constexpr int64_t PLANNER_SILENT_NS = 150'000'000;
// Inputs taking longer than this hold the planner: between them replies
// are read and the queues, triggers included, topped up.
constexpr int64_t FED_WITHIN_NS = 4'000'000;

} // namespace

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

// ---- Stream -------------------------------------------------------------------

static Controller::Link::Ptr opened(Controller::Link::Ptr link) {
  if (!link)
    throw std::invalid_argument("Motion needs an open controller link");
  return link;
}

Stream::Stream(Controller::Link::Ptr link, Options options)
    : link_(opened(std::move(link))), host_(link_->clock()), options_(options),
      inbox_(std::make_shared<Inbox>()), journal_(std::make_unique<Journal>()),
      hostAliveNs_(hostNow()), served_(std::make_shared<Served>(hostNow())), inlet_(std::make_shared<Inlet>()) {
  inlet_->stream = this;
  planner_ = std::make_unique<Planner>(*this);
  meter_ = std::make_unique<Meter::ThreadMeter>(
      "motion", std::vector<std::string>{"input", "link"},
      std::vector<std::string>{"segments", "triggers"}, hostNow() / 1'000'000);
  auto inbox = inbox_;
  exposureSub_ = link_->onExposure([inbox](const Packet::Exposure &x) {
    inbox->post([x](Planner &p) { p.onExposure(x); });
  });
  faultSub_ = link_->onFault([inbox, served = served_, faults = faults_, &host = host_](const Packet::Fault &f) {
    const int64_t received = host.nowNs();
    const int64_t silentNs = received - served->atNs;
    if (Packet::FaultKind(f.kind) == Packet::FaultKind::Underrun && silentNs >= PLANNER_SILENT_NS &&
        !served->told.exchange(true)) {
      FaultRecord rec;
      rec.kind = "plannerSilent";
      rec.detail = "the mirrors braked after no planner service for " + std::to_string(silentNs / 1'000'000) + " ms";
      rec.value = int32_t(silentNs / 1000);
      rec.atNs = received;
      faults->emit(rec);
    }
    inbox->post([f, received](Planner &p) { p.onFault(f, received); });
  });
  stateSub_ = link_->onState([inbox, &host = host_](const Packet::State &st) {
    const int64_t received = host.nowNs();
    inbox->post([st, received](Planner &p) { p.onState(st, received, received, true); });
  });
  closedSub_ = link_->onClosed([inbox](const std::string &reason) {
    inbox->post([reason](Planner &p) {
      p.stopBoth("closed", reason);
      for (auto &l : p.lanes)
        l.program = {};
      p.touring = false;
    });
  });
  if (host_.stepped())
    planner_->sendHalt();
  else
    thread_ = std::thread(&Stream::run, this);
}

Stream::~Stream() { close(); }

void Stream::post(std::function<void(Planner &)> command, Source source, uint64_t key) {
  inbox_->post(std::move(command), source == Source::Link ? "link" : "input", key);
}

// A test's stall, before a queued input or a service.
void Stream::sleepStall() {
  if (!stalling_.load(std::memory_order_acquire))
    return;
  uint32_t ms = 0;
  {
    std::scoped_lock lk(stallMtx_);
    if (stalls_.times && hostNow() >= stalls_.nextNs) {
      ms = stalls_.ms;
      stalls_.nextNs = hostNow() + stalls_.everyNs;
      if (!--stalls_.times)
        stalling_ = false;
    }
  }
  if (ms)
    host_.sleep(int64_t(ms) * 1'000'000);
}

void Stream::run() {
  set_thread_name("motion");
  raisePriority();
  planner_->sendHalt();
  for (;;) {
    {
      std::unique_lock lk(inbox_->mtx);
      if (inbox_->queue.empty() && !inbox_->stopping)
        inbox_->cv.wait_for(lk, std::chrono::microseconds(LOOP_PERIOD_US));
    }
    if (!cycle())
      break;
  }
  haltLast().wait_for(std::chrono::milliseconds(HALT_WAIT_MS));
}

bool Stream::cycle() {
  std::deque<Inbox::Item> batch;
  {
    std::scoped_lock lk(inbox_->mtx);
    if (inbox_->stopping)
      return false;
    batch.swap(inbox_->queue);
  }
  std::stable_partition(batch.begin(), batch.end(),
                        [](const Inbox::Item &i) { return i.input == nullptr; });
  const int64_t begin = hostNow();
  meter_->begin(begin / 1'000'000);
  // A keyed input is superseded by a later one of its key, unless another
  // input comes between them.
  std::vector<bool> superseded(batch.size());
  std::vector<uint64_t> later;
  for (size_t i = batch.size(); i-- > 0;) {
    const Inbox::Item &item = batch[i];
    if (!item.key) {
      if (item.input)
        later.clear();
    } else if (std::find(later.begin(), later.end(), item.key) != later.end()) {
      superseded[i] = true;
    } else {
      later.push_back(item.key);
    }
  }
  for (size_t i = 0; i < batch.size(); i++) {
    const Inbox::Item &item = batch[i];
    if (item.input)
      meter_->ingest(item.input, hostNow() / 1'000'000);
    if (superseded[i])
      continue;
    if (hostNow() - begin > FED_WITHIN_NS) {
      for (const Inbox::Item &reply : inbox_->replies())
        reply.command(*planner_);
      planner_->keepFed();
    }
    if (item.input)
      sleepStall();
    item.command(*planner_);
  }
  sleepStall();
  served_->atNs = hostNow();
  served_->told = false;
  planner_->reserve.served(served_->atNs);
  const uint64_t packets = metrics_.segmentPackets;
  planner_->service();
  const int64_t end = hostNow();
  if (metrics_.segmentPackets != packets)
    meter_->emit("segments", end / 1'000'000);
  meter_->end(end / 1'000'000);
  return true;
}

std::future<void> Stream::haltLast() {
  auto done = std::make_shared<std::promise<void>>();
  auto finished = done->get_future();
  link_->halt([done](Controller::Result<Packet::HaltAck> &&) { done->set_value(); });
  return finished;
}

void Stream::close() {
  std::scoped_lock lk(closeMtx_);
  if (closed_)
    return;
  closed_ = true;
  claim(LEFT | RIGHT);
  {
    std::scoped_lock ik(inlet_->mtx);
    inlet_->stream = nullptr;
  }
  std::vector<LinkPtr> links;
  {
    std::scoped_lock kk(linksMtx_);
    links.swap(links_);
  }
  for (const LinkPtr &l : links)
    l->release();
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
  } else {
    haltLast();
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
  {
    std::scoped_lock lk(configMtx_);
    calibration.generation = calibration_.generation + 1;
    calibration_ = calibration;
  }
  post([c = std::move(calibration)](Planner &p) mutable { p.setCalibration(std::move(c)); });
}

void Stream::setProfile(Profile profile) {
  const int64_t at = hostNow();
  {
    std::scoped_lock lk(configMtx_);
    askedProfile_ = profile;
  }
  post([profile, at](Planner &p) {
    p.grantedNs = at;
    p.setProfile(profile);
  });
}

uint64_t Stream::setTrack(uint32_t id, const TrackInput &track) {
  return submitTrack(id, track, Source::Call);
}

namespace {

// An infinite distance is parallel eyes.
bool finite(const Target &target) {
  const Target framed = target.framed();
  return finite(framed.value) && !std::isnan(framed.distance_mm) && finite(target.track.velocity);
}

bool finite(const TrackInput &t) {
  return finite(t.direction) && finite(t.velocity) && !std::isnan(t.distanceMm);
}

} // namespace

uint64_t Stream::submitTrack(uint32_t id, const TrackInput &track, Source source, std::function<void(bool)> answer) {
  const uint64_t update = nextTrackUpdate_++;
  const int64_t aheadNs = track.atNs - hostNow();
  const bool whole = finite(track);
  StampGate::Verdict verdict;
  {
    std::scoped_lock lk(configMtx_);
    verdict = whole ? trackStamps_.sample(id, aheadNs) : trackStamps_.refuse(id);
    if (verdict == StampGate::Verdict::Taken)
      tracks_[id] = track;
  }
  if (verdict != StampGate::Verdict::Taken) {
    if (verdict == StampGate::Verdict::Tell) {
      const auto ms = whole ? int32_t(std::min<int64_t>(aheadNs / 1'000'000, INT32_MAX)) : 0;
      post([id, ms, kind = whole ? "trackAhead" : "trackNotFinite"](Planner &p) { p.fault(kind, -1, "", ms, id); }, source);
    }
    if (answer)
      answer(false);
    return update;
  }
  post(
      [id, track, update, answer = std::move(answer)](Planner &p) {
        p.setTrack(id, track, update);
        if (answer)
          answer(p.flies(id, update, track.direction));
      },
      source, uint64_t(id) + 1);
  return update;
}

void Stream::dropTrack(uint32_t id) {
  {
    std::scoped_lock lk(configMtx_);
    tracks_.erase(id);
    trackStamps_.forget(id);
  }
  post([id](Planner &p) { p.tracks.erase(id); });
}

Refusal Stream::unreachable(uint8_t eyes, const Aim (&aim)[2], Vec2 *shortVolts) const {
  for (int e = 0; e < 2; e++)
    if (eyes & (1 << e)) {
      const Target target = resolve(aim[e], tracks());
      if (!finite(target))
        return {Fault::Range, e};
      if (const Fault f = reach(e, target, shortVolts ? shortVolts + e : nullptr); f != Fault::None)
        return {f, e};
    }
  return {};
}

Followed Stream::follow(uint8_t eyes, const Aim (&aim)[2]) {
  Followed out;
  static_cast<Refusal &>(out) = unreachable(eyes, aim, out.shortVolts);
  if (out.fault != Fault::None)
    return out;
  const Claim claimed = claim(eyes);
  out.superseded = stopUnseen_;
  if (!out.superseded)
    submitFollow(claimed, aim, Source::Call);
  return out;
}

Refusal Stream::follow(const Claim &claim, const Aim (&aim)[2]) {
  if (const auto refused = unreachable(claim.eyes, aim); refused.fault != Fault::None)
    return refused;
  submitFollow(claim, aim, Source::Link);
  return {};
}

void Stream::stand(uint8_t eyes, const ClaimCounts &of, const std::array<Program, 2> *programs) {
  std::scoped_lock lk(configMtx_);
  const uint8_t taken = stopped_.movable(eyes, of);
  for (int e = 0; e < 2; e++)
    if (taken & (1 << e)) {
      standing_[e].reset();
      if (programs)
        standing_[e] = Standing{(*programs)[e].aim, (*programs)[e].follow};
    }
}

ClaimCounts Stream::stop(uint8_t eyes) {
  for (int e = 0; e < 2; e++)
    if (eyes & (1 << e))
      ++revoked_[e];
  const ClaimCounts of = claim(eyes).of;
  std::scoped_lock lk(configMtx_);
  for (int e = 0; e < 2; e++)
    if (stopped_.movable(eyes, of) & (1 << e))
      standing_[e].reset();
  stopped_.halt(eyes, of);
  return of;
}

void Stream::dropped(int e, const Program &program) {
  std::scoped_lock lk(configMtx_);
  if (standing_[e] && standing_[e]->follow == program.follow)
    standing_[e].reset();
}

Vec2 Stream::shortfall(int e) const {
  std::optional<Aim> aim;
  {
    std::scoped_lock lk(configMtx_);
    if (standing_[e])
      aim = standing_[e]->aim;
  }
  if (!aim || aim->track)
    return {};
  return dToVolts(laneNow(e).toEdge(aim->target));
}

void Stream::submitFollow(const Claim &claim, const Aim (&aim)[2], Source source) {
  std::array<Program, 2> programs;
  const uint64_t follow = nextFollow_++;
  for (int e = 0; e < 2; e++) {
    programs[e].kind = Program::Kind::Follow;
    programs[e].aim = aim[e];
    programs[e].follow = follow;
  }
  stand(claim.eyes, claim.of, &programs);
  post(
      [eyes = claim.eyes, of = claim.of, programs](Planner &p) {
        const Program both[2] = {programs[0], programs[1]};
        if (const uint8_t moving = p.halts.movable(eyes, of))
          p.setPrograms(moving, both);
      },
      source);
}

uint64_t Stream::expose(const ExposeRequest &request) {
  const uint64_t id = nextRequest_++;
  post([request, id](Planner &p) { p.expose(request, id); });
  return id;
}

void Stream::cancelExposure(uint64_t requestId) {
  post([requestId](Planner &p) { p.cancelExposure(requestId); });
}

void Stream::halt(uint8_t eyes) {
  post([eyes, of = stop(eyes)](Planner &p) {
    p.halts.halt(eyes, of);
    if (eyes == (LEFT | RIGHT)) {
      p.giveUpWaiting(true);
      p.halt();
    } else
      for (int e = 0; e < 2; e++)
        if (eyes & (1 << e))
          p.haltLane(e);
  });
}

void Stream::hold(uint8_t eyes) {
  post([eyes, of = stop(eyes)](Planner &p) {
    if (const uint8_t held = p.halts.movable(eyes, of)) {
      p.halts.halt(held, of);
      p.hold(held);
    }
  });
}

void Stream::stopSeen() {
  // Revoked first, for a setpoint reads the two the other way round.
  for (auto &links : revoked_)
    ++links;
  stopUnseen_ = false;
}

void Stream::setRepeatLaps(bool on) {
  post([on](Planner &p) { p.repeatLaps = on; });
}

void Stream::setReadout(const PerCamera &readoutUs) {
  post([readoutUs](Planner &p) { p.setReadout(readoutUs); });
}

Metrics Stream::probe() const {
  Metrics out;
  {
    std::scoped_lock lk(metricsMtx_);
    out = metrics_;
    auto &m = const_cast<Metrics &>(metrics_);
    m.maxLoopGapUs = m.tickJitterUs = m.maxLateWriteUs = 0;
    m.envelopePeak[0] = m.envelopePeak[1] = 0;
    for (auto &l : m.lanes)
      l.minDepthUs = -1;
  }
  planningProbed_ = true;
  {
    std::scoped_lock lk(linksMtx_);
    out.links = uint32_t(std::count_if(links_.begin(), links_.end(),
                                       [](const LinkPtr &l) { return l->stats().open; }));
  }
  out.exposureRecordsDropped = recordsOut_->dropped();
  for (const auto &events : exposureOut_)
    out.exposureRecordsDropped += events->dropped();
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

void Stream::stall(uint32_t ms, uint32_t everyMs, uint32_t times) {
  std::scoped_lock lk(stallMtx_);
  stalls_ = {ms, ms ? times : 0, int64_t(everyMs) * 1'000'000, hostNow()};
  stalling_ = stalls_.times > 0;
}

} // namespace Motion
