// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include "rig.h"

#include <algorithm>
#include <cinttypes>
#include <cstdarg>
#include <cstdio>
#include <cstdlib>

#include <Protocol/Names.h>

#include "../../firmware/include/Store.h"
#include "../fw-sim/records.h"

namespace Virtual {

using namespace Motion;

namespace {

[[noreturn]] void broken(const char *what) {
  std::fprintf(stderr, "virtual rig: %s\n", what);
  std::exit(1);
}

::Calibration::Bounded within(double value, double spread) {
  return {float(value), float(value * (1 - spread)), float(value * (1 + spread))};
}

::Calibration::MirrorAxis axis(double hz, double q) {
  return {within(hz, 0.02), within(q, 0.25), within(1.0 / 1100, 0.1), {25, 0, 200}, 0.2f};
}

::Calibration::Mirror mirror(::Calibration::MirrorAxis x, ::Calibration::MirrorAxis y) {
  ::Calibration::Mirror m{};
  m.x = x;
  m.y = y;
  m.filter = {uint8_t(::Calibration::FilterModel::Bessel5), 0, 120, {120, 1000}, 0.6f};
  m.voltage_limit = 170;
  m.slew_volts_per_ms = 8;
  return m;
}

template <class T> void commit(Records::Subject subject, uint8_t id, const T &record) {
  const Records::Bytes bytes = Records::record(subject, id, record);
  if (Store::commit(bytes.data(), uint16_t(bytes.size())))
    broken("the controller refused a record");
}

template <class T> std::vector<uint8_t> bytesOf(const T &payload) {
  const auto *p = reinterpret_cast<const uint8_t *>(&payload);
  return {p, p + sizeof payload};
}

void line(std::string &out, const char *format, ...) {
  char text[512];
  va_list args;
  va_start(args, format);
  std::vsnprintf(text, sizeof text, format, args);
  va_end(args);
  out += text;
  out += '\n';
}

template <class... T> void add(std::string &out, T... values) {
  char text[32];
  ((std::snprintf(text, sizeof text, " %.17g", double(values)), out += text), ...);
}

void note(std::string &out, const ExposureRecord &r) {
  line(out, "%s id %u visit %u request %" PRIu64 "/%u open %" PRIu64 " trigger %" PRId64 " reason %s", statusOf(r).c_str(),
       r.id, r.visitId, r.requestId, r.occurrence, r.plannedOpenUs, r.triggerNs, r.reason.c_str());
  out += " record";
  add(out, r.frameId, r.cameras, r.triggerUs, r.releaseUs, r.releaseNs, r.pulseUs, r.maxLateWriteUs, int(r.origin), r.jumpUs,
      int(r.jumpBound), r.strayRad, r.slot, r.program, int(r.profile));
  out += '\n';
  for (const EyeExposure &e : r.eyes) {
    if (!e.present)
      continue;
    out += " eye";
    add(out, e.pulseUs, e.riseUs, e.fallUs, e.riseNs, e.fallNs, e.seqAtRise, e.seqAtFall, e.atRise.x, e.atRise.y, e.atFall.x,
        e.atFall.y, e.lagUs.x, e.lagUs.y, e.sweepToleranceD, e.reach, e.residualD, e.residualRad, e.intended, e.intendedAngle.x,
        e.intendedAngle.y, e.intendedVolts.x, e.intendedVolts.y, e.centerAngle.x, e.centerAngle.y, e.tracked,
        e.trackDirection.x, e.trackDirection.y, e.trackAgeUs, e.trackShifted, e.trackShift.x, e.trackShift.y);
    out += "\n  updates";
    for (const uint64_t u : e.trackUpdates)
      add(out, u);
    out += "\n  segments";
    for (const SentSegment &s : e.segments)
      add(out, s.seq, s.tUs, s.p0.x, s.p0.y, s.segment.duration_us, s.segment.p1x, s.segment.p1y, s.segment.p2x, s.segment.p2y,
          s.segment.p3x, s.segment.p3y);
    out += "\n  mirror";
    for (const MirrorSample &m : e.mirror)
      add(out, m.tUs, m.d.x, m.d.y, m.planned.x, m.planned.y);
    out += '\n';
  }
}

void note(std::string &out, const Metrics &m) {
  out += "metrics";
  add(out, m.replans, m.lateRetries, m.underruns, m.restarts, m.faults, m.segmentPackets, m.segments, m.triggerPackets,
      m.statePackets, m.exposures, m.skipped, m.unpaced, m.offPath, m.strobeLate, m.trackShifts, m.unrecorded, m.clamps,
      m.triggersQueued, m.repeats, m.planning.count);
  for (const LaneMetrics &l : m.lanes)
    add(out, l.depthUs, l.playingSeq, l.tailSeq, l.free, l.inFlight, l.revision, l.commandPeakVolts.x, l.commandPeakVolts.y);
  out += '\n';
}

} // namespace

std::string statusOf(const ExposureRecord &r) {
  return r.skipped                                    ? "Skipped"
         : r.unpaced                                  ? "Unpaced"
         : r.unrecorded                               ? "Unrecorded"
         : r.offPath                                  ? "OffPath"
         : r.strobe == ExposureRecord::Strobe::Late   ? "Late"
         : r.strobe == ExposureRecord::Strobe::Short  ? "Short"
                                                      : Protocol::Names::status(r.status);
}

Rig::Rig(RigOptions options) : world(options.costs), profile_(options.profile) {
  const ::Calibration::Mirror records[2] = {
      mirror(axis(319.64, 29.65), axis(317.71, 27.85)),
      mirror(axis(328.67, 28.69), axis(327.34, 27.79))};
  commit(Records::Subject::L, 0x11, records[0]);
  commit(Records::Subject::R, 0x12, records[1]);
  const ::Calibration::Binding binding = Records::binding(0x11, 0x12);
  commit(Records::Subject::Rig, 0x15, binding);
  Packet::Bind bind{};
  std::copy(std::begin(binding.serials), std::end(binding.serials), bind.serials);
  if (!ask(Protocol::SET, Protocol::BIND, bytesOf(bind)).ok())
    broken("BIND refused");
  Packet::Enable on{};
  on.enable = 1;
  on.profile = uint8_t(options.profile);
  const auto granted = ask(Protocol::SET, Protocol::ENABLE, bytesOf(on));
  if (!granted.ok() || granted.payload.size() != sizeof(Packet::EnableReply) ||
      granted.payload[1] != uint8_t(options.profile))
    broken("ENABLE did not grant the profile");

  if (const char *laps = std::getenv("SCANS"))
    options.stream.repeatLaps = std::string(laps) == "repeated";
  world.start(options.stream);
  exposureSub_ = stream().onExposure([this](const ExposureRecord &r) {
    exposures.push_back(r);
    note(notes, r);
  });
  faultSub_ = stream().onFault([this](const FaultRecord &f) {
    faults.push_back(f);
    line(notes, "fault %s lane %d value %d seq %u at %" PRId64 " %s", f.kind.c_str(), f.lane, f.value,
         f.seq, f.atNs, f.detail.c_str());
    if (std::getenv("VERBOSE"))
      std::printf("  %.1f ms fault %s lane %d value %d %s\n", double(f.atNs) / 1e6 - 1e6, f.kind.c_str(),
                  f.lane, f.value, f.detail.c_str());
  });
  stream().setHostProbe([this] {
    if (responsive)
      world.at(now() + 100 * US, [this] { stream().hostAlive(); });
  });
  world.link().setHostProbe([this] {
    if (responsive)
      world.at(now() + 100 * US, [this] { world.link().hostAlive(); });
  });
  stream().setProfile(options.profile);
  for (int e = 0; e < 2; e++) {
    calibration.eyes[e] = options.eyes[e];
    for (auto &profile : calibration.limits)
      profile[e].range_d = std::min<int16_t>(
          profile[e].range_d, int16_t(std::floor(options.rangeVolts * 65535 / 400)));
  }
  applyMirrors(records, calibration);
  calibration.id = "rig";
  stream().setCalibration(calibration);
  home();
  if (!world.runUntil(
          [&] {
            const Metrics m = stream().probe();
            return m.lanes[0].state == "streaming" && m.lanes[1].state == "streaming";
          },
          3 * SEC))
    broken("the lanes do not stream");
  world.run(300 * MS);
}

Rig::~Rig() {
  exposureSub_.cancel();
  faultSub_.cancel();
}

Controller::Response Rig::ask(Protocol::Method method, Protocol::Property property,
                              const std::vector<uint8_t> &payload) {
  std::optional<Controller::Response> reply;
  world.link().request(method, property, payload.data(), payload.size(),
                       [&](Controller::Response &&r) { reply = std::move(r); });
  world.runUntil([&] { return reply.has_value(); }, 5 * SEC);
  if (!reply)
    broken("no reply");
  return *reply;
}

void Rig::post(bool on) {
  Packet::Enable request{};
  request.enable = on;
  request.profile = uint8_t(profile_);
  world.link().request(Protocol::SET, Protocol::ENABLE, reinterpret_cast<const uint8_t *>(&request),
                       sizeof request, [](Controller::Response &&) {});
}

std::vector<std::string> Rig::shutDown() {
  constexpr int64_t LEASE = int64_t(Protocol::Limits::LEASE_US) * US;
  std::vector<std::string> wrong;
  note(notes, stream().probe());
  world.close();
  world.run(100 * MS);
  if (!world.atRest())
    wrong.push_back("moving 100 ms after its stream closed");
  world.stallHost(LEASE + 50 * MS);
  if (!world.atRest())
    wrong.push_back("moving after the host died");
  if (world.rail())
    wrong.push_back("powered a lease after the host died");
  return wrong;
}

void Rig::strobes(uint32_t openUs, uint32_t readoutUs) {
  for (int camera : {1, 2})
    world.strobes[camera] = {true, 30, openUs - 20, 5, readoutUs, 0};
}

void Rig::follow(uint8_t eyes, Vec2 direction) {
  Aim aim[2];
  for (int e = 0; e < 2; e++)
    aim[e].target = eyes == (LEFT | RIGHT) ? Target::direction(direction) : Target::angle(direction);
  stream().follow(eyes, aim);
}

void Rig::home() {
  follow(LEFT, directionOf(765, WIDE_ROW_PX));
  follow(RIGHT, directionOf(765, WIDE_ROW_PX));
}

ScanTiming Rig::scan(int eye, Program program, int64_t *anchorNs) {
  program.kind = Program::Kind::Scan;
  Program programs[2] = {program, program};
  if (stream().scan(uint8_t(1 << eye), programs).fault != Fault::None)
    broken("a scan is refused");
  if (anchorNs)
    *anchorNs = programs[eye].phaseAnchorNs;
  return programs[eye].timed->timing;
}

void Rig::watchPeak() {
  world.at(now() + 5 * MS, [this] { watchPeak(); });
  if (const auto p = stream().poseAt(now()))
    for (const EyePose &e : p->eyes)
      for (double d : {e.valid ? e.d.x : 0, e.valid ? e.d.y : 0, e.mirrorValid ? e.mirror.x : 0,
                       e.mirrorValid ? e.mirror.y : 0})
        peakVolts = std::max(peakVolts, std::fabs(d) / Protocol::Limits::D_PER_VOLT);
}

Shape strip(uint32_t rowUs, double ampRad, double axisRad, uint32_t flybackUs) {
  Shape s = Shape::rasterScan(1, rowUs, 0, flybackUs, ampRad, 0, 3000);
  s.raster.axis_rad = axisRad;
  return s;
}

Shape ring(uint32_t periodUs, double ampRad, double axisRad) {
  return Shape::ellipse({periodUs, ampRad, 1, axisRad, false});
}

// ---- tracks -----------------------------------------------------------------

std::optional<TrackInput> ImmTrack::ingest(double xPx, double yPx, int64_t atNs, uint32_t maxAgeUs,
                                           double distanceMm) {
  const auto restart = [&] {
    x_.reset(xPx);
    y_.reset(yPx);
  };
  const int64_t gap = atNs - lastNs_;
  if (lastNs_ < 0 || std::llabs(gap) > maxGapNs_) {
    restart();
  } else if (gap <= 0) {
    return std::nullopt;
  } else {
    double xz, xs, yz, ys;
    x_.step(double(gap) / 1e9, xPx, xz, xs);
    y_.step(double(gap) / 1e9, yPx, yz, ys);
    const double dx = xPx - xz, dy = yPx - yz;
    if (dx * dx / xs + dy * dy / ys > tuning_.gate)
      restart();
  }
  lastNs_ = atNs;
  const Imm::Vec3 x = x_.combinedState(), y = y_.combinedState();
  const double zx = (x[0] - WIDE_CX) / WIDE_F, zy = (y[0] - WIDE_CY) / WIDE_F;
  TrackInput t;
  t.direction = {std::atan(zx), std::atan(zy)};
  t.velocity = {x[1] / WIDE_F / (1 + zx * zx), y[1] / WIDE_F / (1 + zy * zy)};
  t.distanceMm = distanceMm;
  t.atNs = atNs;
  t.maxAgeUs = maxAgeUs;
  return t;
}

void ImmTrack::miss(int64_t atNs) {
  const int64_t gap = atNs - lastNs_;
  if (lastNs_ < 0 || gap <= 0)
    return;
  if (gap > maxGapNs_) {
    lastNs_ = -1;
    return;
  }
  double z, s;
  x_.step(double(gap) / 1e9, std::nan(""), z, s);
  y_.step(double(gap) / 1e9, std::nan(""), z, s);
  lastNs_ = atNs;
}

SegmentMotion::State SegmentMotion::at(double t) const {
  constexpr double MIDDLE = 768, W = 3.14159265358979323846;
  if (kind == Kind::Sine)
    return {MIDDLE + amplitudePx * std::sin(W * t + phase), amplitudePx * W * std::cos(W * t + phase)};
  const double period = 4 * amplitudePx / speedPxS;
  double u = t / period + phase / (2 * W);
  u -= std::floor(u);
  return u < 0.5 ? State{MIDDLE - amplitudePx + 4 * amplitudePx * u, speedPxS}
                 : State{MIDDLE + amplitudePx - 4 * amplitudePx * (u - 0.5), -speedPxS};
}

double quantile(std::vector<double> v, double f) {
  if (v.empty())
    return std::nan("");
  std::sort(v.begin(), v.end());
  return v[std::min(v.size() - 1, size_t(double(v.size()) * f))];
}

static uint32_t nextTrack = 100;

TourResult fly(Rig &rig, const TourCase &c, const std::function<void(double seconds)> &each) {
  constexpr uint32_t WINDOW_US = 12'300;
  World &world = rig.world;
  rig.home();
  world.run(300 * MS);
  const uint32_t id = nextTrack++;
  const int64_t latencyNs = (c.imm ? 10 : 20) * MS;
  int64_t t0 = rig.now();
  const auto truth = [&](int64_t ns) { return c.motion.at(double(ns - t0) / 1e9); };

  ImmTrack imm;
  const char *other = std::getenv("SEED");
  double seed = other ? std::atof(other) : c.seed;
  const auto gauss = [&] {
    double s = 0;
    for (int i = 0; i < 6; i++) {
      seed = std::fmod(seed * 1103515245 + 12345, 2147483648.0);
      s += seed / 2147483648.0;
    }
    return (s - 3) * std::sqrt(2.0);
  };
  bool feeding = true;
  const std::function<void()> feed = [&] {
    if (!feeding)
      return;
    world.at(rig.now() + 10 * MS, feed);
    const int64_t at = rig.now() - latencyNs;
    const auto s = truth(at);
    const double x = s.x + c.noisePx * gauss(), y = WIDE_ROW_PX + c.noisePx * gauss();
    if (c.imm) {
      if (const auto t = imm.ingest(x, y, at, 100'000))
        rig.stream().setTrack(id, *t);
      return;
    }
    TrackInput t;
    t.direction = directionOf(x, y);
    t.velocity = {(s.v + c.noisePx / 0.7 * 40 * gauss()) / WIDE_F, 0};
    t.atNs = at;
    t.maxAgeUs = 100'000;
    rig.stream().setTrack(id, t);
  };
  const size_t firstExposure = rig.exposures.size(), firstFault = rig.faults.size();
  const Metrics before = rig.stream().probe();
  feed();
  world.run(40 * MS);
  t0 = rig.now();

  std::vector<VisitRequest> visits;
  for (int e = 0; e < 2; e++) {
    const auto amp = [&](double foveaPx) { return std::atan(foveaPx / FOVEA_PER_WIDE[e] / WIDE_F); };
    VisitRequest v;
    v.id = uint32_t(e);
    v.eyes = uint8_t(1 << e);
    v.cameras = e ? CAMERA_R : CAMERA_L;
    v.aim.track = id;
    v.pulseUs[0] = v.pulseUs[1] = WINDOW_US;
    v.dwellUs = WINDOW_US;
    if (c.shape == TourCase::Shape::Ring)
      v.shape = ring(WINDOW_US, amp(330));
    if (c.shape == TourCase::Shape::LineX || c.shape == TourCase::Shape::LineY) {
      v.shape = strip(uint32_t(std::lround(WINDOW_US * 1.12)), amp(550),
                      c.shape == TourCase::Shape::LineX ? 0 : 90 * DEG);
      v.dwellUs = 0;
      v.fastest = true;
      v.sweepToleranceD = 8;
    }
    visits.push_back(v);
  }
  TourResult out;
  out.refused = rig.stream().visits(visits, true).fault != Fault::None;
  const int64_t from = rig.now();
  rig.peakVolts = 0;
  for (int k = 0; k < int(c.seconds * 4); k++) {
    if (each)
      each(k / 4.0);
    world.run(250 * MS);
    const Metrics m = rig.stream().probe();
    out.faultedProbes += m.lanes[0].state == "faulted" || m.lanes[1].state == "faulted";
  }
  const int64_t until = rig.now();
  feeding = false;
  const Metrics after = rig.stream().probe();
  out.peakVolts = rig.peakVolts;
  rig.home();
  rig.stream().dropTrack(id);
  world.run(200 * MS);

  out.underruns = after.underruns - before.underruns;
  out.restarts = after.restarts - before.restarts;
  out.shifts = after.trackShifts - before.trackShifts;
  for (size_t i = firstExposure; i < rig.exposures.size(); i++) {
    const ExposureRecord &r = rig.exposures[i];
    const std::string status = statusOf(r);
    out.statuses[status]++;
    if (status != "Ok")
      continue;
    for (int e = 0; e < 2; e++) {
      const EyeExposure &eye = r.eyes[e];
      if (!eye.present)
        continue;
      out.ok[e]++;
      out.okLate[e] += eye.riseNs >= from + (until - from) / 2;
      if (!eye.tracked || !eye.riseNs || !eye.fallNs)
        continue;
      TourResult::Aim aim{e, truth((eye.riseNs + eye.fallNs) / 2).x, pxOf(eye.trackDirection.x), {},
                          eye.trackAgeUs / 1e3};
      if (eye.trackShifted)
        aim.shiftPx = pxOf(eye.trackDirection.x + eye.trackShift.x) - aim.drawnPx;
      out.ageMs.push_back(aim.ageMs);
      out.errPx.push_back(std::fabs(aim.drawnPx - aim.truePx));
      out.aims.push_back(aim);
    }
  }
  for (size_t i = firstFault; i < rig.faults.size(); i++) {
    const FaultRecord &f = rig.faults[i];
    out.faults[f.kind + "/" + f.detail]++;
    out.planFaults += f.source == FaultRecord::Source::Planner && f.kind == "plan";
  }
  return out;
}

} // namespace Virtual
