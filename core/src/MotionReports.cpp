// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include "MotionPlanner.h"

namespace Motion {

namespace {

const char *programName(Program::Kind kind) {
  switch (kind) {
  case Program::Kind::Follow: return "follow";
  case Program::Kind::Scan: return "scan";
  default: return "idle";
  }
}

} // namespace

void Stream::Planner::onExposure(const Packet::Exposure &x) {
  if (const std::optional<Trigger> t = triggers.fired(x.id))
    publish(*t, x, ExposureJoiner::Source::Controller);
}

void Stream::Planner::publish(const Trigger &t, const Packet::Exposure &x, ExposureJoiner::Source source) {
  const ExposureRecord rec = joiner.join(t, x, source, {lanes[0].lane.get(), lanes[1].lane.get()});
  count(t.skipped ? &Metrics::skipped : &Metrics::exposures);
  if (rec.offPath)
    count(&Metrics::offPath);
  if (rec.strobe != ExposureRecord::Strobe::Ok)
    count(&Metrics::strobeLate);
  if (rec.unpaced)
    count(&Metrics::unpaced);
  if (rec.unrecorded)
    count(&Metrics::unrecorded);
  s.exposures_->emit(rec);
  if (s.recordLinks_.load(std::memory_order_relaxed))
    s.recordsOut_->push(std::make_shared<ExposureRecord>(rec));
  if (source == ExposureJoiner::Source::Controller && x.t_trigger)
    publishEvents(rec);
}

void Stream::Planner::publishEvents(const ExposureRecord &rec) {
  for (int c = 0; c < 3; c++) {
    const uint8_t camera = uint8_t(1 << c);
    if (!(rec.cameras & camera))
      continue;
    auto e = std::make_shared<ExposureEvent>();
    e->camera = camera;
    const int eye = camera == CAMERA_L ? 0 : camera == CAMERA_R ? 1 : -1;
    const bool strobed = eye >= 0 && rec.eyes[eye].riseNs && rec.eyes[eye].fallNs;
    e->openNs = strobed ? rec.eyes[eye].riseNs : rec.triggerNs;
    e->closeNs = strobed ? rec.eyes[eye].fallNs
                 : rec.releaseNs ? rec.releaseNs
                                 : rec.triggerNs + int64_t(rec.pulseUs) * 1000;
    e->plannedOpenUs = rec.plannedOpenUs;
    e->pulseUs = rec.pulseUs;
    e->requestId = rec.requestId;
    e->occurrence = rec.occurrence;
    e->slot = rec.slot;
    e->program = rec.program;
    if (eye >= 0) {
      std::scoped_lock lk(s.windowsMtx_);
      s.windows_[eye].add({e->openNs, e->closeNs});
    }
    s.exposureOut_[c]->push(std::move(e));
  }
}

void Stream::Planner::fault(const std::string &kind, int lane, const std::string &detail,
           int32_t value, uint32_t seq, int32_t index,
           std::optional<uint64_t> kept) {
  FaultRecord rec;
  rec.index = index;
  rec.kept = kept;
  rec.kind = kind;
  rec.lane = lane;
  rec.detail = detail;
  rec.value = value;
  rec.seq = seq;
  report(std::move(rec));
}

void Stream::Planner::report(FaultRecord rec) {
  rec.atNs = hostNow();
  rec.atUs = s.clock_.valid() ? uint64_t(std::max(0.0, now())) : 0;
  publish(rec);
}

void Stream::Planner::publish(const FaultRecord &rec) {
  count(&Metrics::faults);
  s.faults_->emit(rec);
}

void Stream::Planner::metricsAdd(uint64_t Metrics::*field, uint64_t n) {
  std::scoped_lock lk(s.metricsMtx_);
  s.metrics_.*field += n;
}

void Stream::Planner::sampleDepth(double n) {
  std::scoped_lock lk(s.metricsMtx_);
  for (int e = 0; e < 2; e++) {
    LaneCtl &l = lanes[e];
    LaneMetrics &m = s.metrics_.lanes[e];
    const double end = s.journal_->endUs(e);
    m.depthUs = std::max(0.0, end - n);
    const bool streaming = enabled && active(e) && !l.resync && !l.faulted && end > n;
    if (streaming)
      m.minDepthUs = m.minDepthUs < 0 ? m.depthUs : std::min(m.minDepthUs, m.depthUs);
    m.state = !active(e)   ? "idle"
              : !enabled   ? "disabled"
              : l.faulted  ? "faulted"
              : l.resync   ? "restarting"
              : streaming  ? "streaming"
                           : "idle";
    m.playingSeq = l.queue.playing();
    m.tailSeq = l.queue.tail();
    m.free = l.queue.room();
    m.inFlight = l.queue.inFlight();
    m.lagUs = lagOf(e);
    m.program = touring ? "tour" : programName(l.applied.kind);
    m.revision = l.revision;
    m.lapSegments = l.lane->lapSegments();
    m.laps = m.lapSegments ? "repeated" : l.lane->lapTooLong() ? "too long" : "streamed";
    m.commandPeakVolts = l.commandPeak / double(Protocol::Limits::D_PER_VOLT);
    m.timing = touring ? std::nullopt : l.timing;
    const Limits &limits = calibration.limits[size_t(profile)][e];
    m.rangeVolts = reachVolts(limits.range_d);
    m.edgeVolts = reachVolts(l.lane->edge());
    m.slewVoltsPerMs = limits.slew_d_per_ms / double(Protocol::Limits::D_PER_VOLT);
  }
  if (s.planningProbed_.exchange(false))
    planning.maxUs = planning.prepareMaxUs = planning.trialMaxUs = 0;
  planning.reserveUs = reserveUs();
  planning.replyUs = reserve.replyUs(hostNow());
  s.metrics_.planning = planning;
  s.metrics_.streaming =
      s.metrics_.lanes[0].state == "streaming" ||
      s.metrics_.lanes[1].state == "streaming";
  s.metrics_.triggersQueued = uint32_t(triggers.queueSize());
  s.metrics_.repeats = uint32_t(triggers.repeatCount());
  s.metrics_.windowsMissed = triggers.windowsMissed();
  s.metrics_.triggerHorizonUs = triggers.horizonUs();
}

} // namespace Motion
