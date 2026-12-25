// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include "MotionStream.h"
#include "PortPipe.h"

#include <algorithm>
#include <array>
#include <set>
#include <cstring>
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

#include <Protocol/Names.h>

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
constexpr uint64_t HEAD_HORIZON_US = 8000, TOUR_HEAD_US = 30'000;
// A binding, refill included, takes at most this share of the planner
// thread: samples meanwhile supersede the one pending.
constexpr double BIND_SHARE = 1.0 / 3;
constexpr int64_t LATE_REPORT_NS = 250'000'000;
// The most of a period a program call draws before it is accepted.
constexpr uint64_t CHECK_SPAN_US = 200'000;
constexpr uint64_t RING_KEEP_US = 5'000'000;
// The reported mirror starts from rest this long before its first sample,
// and keeps its states this long behind.
constexpr uint64_t WARM_US = 250'000, KEEP_US = 300'000;
// A first guess of what a recalibrating replan takes, µs.
constexpr double RECALIBRATE_COST_US = 10'000;
// How close a track sample moved inward comes to where the lanes stop
// taking it: 0.04 px of the wide camera.
constexpr double SHIFT_RESOLUTION_RAD = 2e-5;
// Longer than the reported mirror's warm-up.
constexpr uint64_t WRITTEN_KEEP_US = 1'000'000;
constexpr uint64_t RETIRE_US = 50'000;
constexpr uint64_t REF_KEEP_US = 5'000'000;
// A trigger the controller took reports its record within its strobe
// deadline; one silent this long past it lost its record on the wire.
constexpr uint64_t RECORD_WAIT_US = 1'000'000;
constexpr uint32_t TRIGGER_FREEZE_US = 1000;
// A replaced request keeps its triggers opening this soon past the freeze:
// a chunk still in flight could hold back their withdrawal, or the triggers
// that take their place.
constexpr uint32_t HANDOVER_US = 20'000;
// How far a trigger's open may lie past its window's: triggers sharing an
// open move on by 1 µs each.
constexpr uint64_t OPEN_NUDGE_US = 8;
constexpr int64_t HALT_WAIT_MS = 200;
// Spacing of the checks of planned motion against a new exposure window.
constexpr uint64_t WINDOW_STEP_US = 100;
// A strobe opening later or closing sooner than its trigger by more than
// this marks its exposure Late or Short, µs.
constexpr double STROBE_TOLERANCE_US = 250;
// A program the planner faulted on is retried from rest after a backoff
// that doubles while it keeps failing and resets once it has run clean.
constexpr int64_t RETRY_FIRST_NS = 100'000'000;
constexpr int64_t RETRY_MAX_NS = 2'000'000'000;
constexpr int64_t RETRY_CLEAN_NS = 2'000'000'000;
// Fitted past a brake's landing so the lane ends at rest.
constexpr uint64_t REST_US = 5000;
// A flat segment that ends a queue at rest.
constexpr uint64_t REST_SEGMENT_US = 1000;
// Spacing a camera with no readout is assumed to frame at: a trigger opening
// sooner after the camera's previous close is unpaced.
constexpr uint64_t UNPACED_US = 10'000;
// The exposure windows kept per eye, and how far from a window a frame's
// stamp may fall and still be that window's frame (the exposure-matched
// bricks' rule).
constexpr size_t POSE_WINDOWS = 64;
constexpr int64_t POSE_MATCH_NS = 2'000'000;

// How far ahead the triggers of a repeating exposure are scheduled, at least;
// further where its motion is planned deeper.
constexpr uint64_t REPEAT_HORIZON_US = 100'000;

// A moving queue holds, past the lead, a stall of the planner loop and the
// service it lands in: STALL_MARGIN times the configured reserve or, if
// longer, the longest gap between its services seen lately (halving every
// STALL_HALF_LIFE_NS), up to STALL_MAX_US.
constexpr double STALL_MAX_US = 150'000, STALL_MARGIN = 1.5;
constexpr double STALL_HALF_LIFE_NS = 10e9;
// Inputs taking longer than this hold the planner: between them replies
// are read and the queues, triggers included, topped up.
constexpr int64_t FED_WITHIN_NS = 4'000'000;
// Restarts closer together than RESTART_CLEAN_NS wait a backoff that
// doubles from RESTART_FIRST_NS up to RESTART_MAX_NS.
constexpr int64_t RESTART_FIRST_NS = 50'000'000, RESTART_MAX_NS = 1'000'000'000,
                  RESTART_CLEAN_NS = 2'000'000'000;
// Underruns of a starved tour before it stops (Planner::starvedTour).
constexpr int STARVED_TOURS = 3;
// Restarts in a row, each within RESTART_CLEAN_NS of the last, before a
// tour stops: it would only fault the same way again.
constexpr int RESTARTED_TOURS = 5;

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

std::string refusal(const Controller::Response &r) {
  if (r.failure == Failure::Rejected)
    return Protocol::Names::status(r.status) + (r.reason.empty() ? "" : ": " + r.reason);
  return r.reason.empty() ? "request failed" : r.reason;
}

uint8_t camerasOf(uint8_t eyes) {
  return (eyes & LEFT ? CAMERA_L : 0) | (eyes & RIGHT ? CAMERA_R : 0);
}

uint8_t eyesOf(uint8_t cameras) {
  return (cameras & CAMERA_L ? LEFT : 0) | (cameras & CAMERA_R ? RIGHT : 0);
}

Track trackFrom(uint32_t id, const TrackInput &in, const ClockModel &clock,
                uint32_t leadUs = 0) {
  Track t;
  t.id = id;
  t.direction = in.direction;
  t.velocity = in.velocity;
  t.distance_mm = in.distanceMm;
  t.t_ref_us = uint64_t(std::max(0.0, clock.toController(in.atNs) - leadUs));
  t.max_age_us = in.maxAgeUs;
  return t;
}

// The frame a shape on a track with no sample yet is checked in: still, at
// the wide frame's centre.
Target unsampled(uint32_t id) {
  Track t;
  t.id = id;
  return Target::tracked(t);
}

uint64_t anchorFrom(int64_t hostNs, const ClockModel &clock, uint32_t leadUs = 0) {
  if (!hostNs || !clock.valid())
    return 0;
  return uint64_t(std::max(0.0, clock.toController(hostNs) - leadUs));
}

// Mirror samples on the grid within [from, until), at `mirror(t)`.
template <class Mirror>
std::vector<MirrorSample> sampleMirror(uint64_t from, uint64_t until, Mirror mirror) {
  std::vector<MirrorSample> out;
  for (uint64_t t = (from + MIRROR_STEP_US - 1) / MIRROR_STEP_US * MIRROR_STEP_US; t < until;
       t += MIRROR_STEP_US)
    out.push_back({t, mirror(double(t))});
  return out;
}

} // namespace

namespace {

// Per axis, a brake from position p at velocity v (d, d/µs) ending at rest
// after T µs: constant deceleration in the baseline profile; in the lifted
// profile a single step to the velocity that lands it in T, the damped
// half period. T = 0 jumps to rest.
struct BrakeAxis {
  double p, v, rest, T;
  bool decelerating;

  double at(double tau) const {
    if (tau >= T)
      return rest;
    return decelerating ? p + v * tau - v * tau * tau / (2 * T) : p + (rest - p) * tau / T;
  }
  double rate(double tau) const {
    if (tau >= T)
      return 0;
    return decelerating ? v * (1 - tau / T) : (rest - p) / T;
  }
};

int16_t roundD(double d) {
  return int16_t(std::lround(std::clamp(d, -double(L::D_MAX), double(L::D_MAX))));
}

// Exact for the quadratic and linear pieces of a BrakeAxis.
Segment hermite(const BrakeAxis (&a)[2], double from, double to) {
  const double D = to - from;
  Segment g{uint16_t(std::lround(D)), 0, 0, 0, 0, 0, 0};
  const auto axis = [&](const BrakeAxis &b, int16_t &p1, int16_t &p2, int16_t &p3) {
    p1 = roundD(b.at(from) + b.rate(from) * D / 3);
    p2 = roundD(b.at(to) - b.rate(to) * D / 3);
    p3 = roundD(b.at(to));
  };
  axis(a[0], g.p1x, g.p2x, g.p3x);
  axis(a[1], g.p1y, g.p2y, g.p3y);
  return g;
}

Vec2 commandAt(const std::deque<SentSegment> &ring, double t) {
  const auto next = std::upper_bound(ring.begin(), ring.end(), t, [](double v, const SentSegment &g) {
    return v < double(g.tUs);
  });
  if (next == ring.begin())
    return {double(ring.front().p0.x), double(ring.front().p0.y)};
  const SentSegment &g = *std::prev(next);
  const Sample q =
      evaluate(g.p0, g.segment, float(std::min(t - double(g.tUs), double(g.segment.duration_us))));
  return {q.x, q.y};
}

// Largest |value| of the cubic Bézier through control points a, b, c, d.
double cubicPeak(double a, double b, double c, double d) {
  const auto at = [&](double u) {
    const double v = 1 - u;
    return v * v * v * a + 3 * v * v * u * b + 3 * v * u * u * c + u * u * u * d;
  };
  double peak = std::max(std::fabs(a), std::fabs(d));
  // The derivative over 3: p u² + q u + w.
  const double p = -a + 3 * b - 3 * c + d, q = 2 * (a - 2 * b + c), w = b - a;
  const auto consider = [&](double u) {
    if (u > 0 && u < 1)
      peak = std::max(peak, std::fabs(at(u)));
  };
  if (std::fabs(p) < 1e-12) {
    if (std::fabs(q) > 1e-12)
      consider(-w / q);
  } else if (const double disc = q * q - 4 * p * w; disc >= 0) {
    consider((-q + std::sqrt(disc)) / (2 * p));
    consider((-q - std::sqrt(disc)) / (2 * p));
  }
  return peak;
}

// The first `dt` µs of `g` from p0.
Segment head(Point16 p0, const Segment &g, uint16_t dt) {
  const double u = double(dt) / g.duration_us;
  const auto split = [u](double a, double b, double c, double d, int16_t &q1, int16_t &q2,
                         int16_t &q3) {
    const double ab = a + (b - a) * u, bc = b + (c - b) * u, cd = c + (d - c) * u;
    const double abc = ab + (bc - ab) * u, bcd = bc + (cd - bc) * u;
    q1 = roundD(ab);
    q2 = roundD(abc);
    q3 = roundD(abc + (bcd - abc) * u);
  };
  Segment out{dt, 0, 0, 0, 0, 0, 0};
  split(p0.x, g.p1x, g.p2x, g.p3x, out.p1x, out.p2x, out.p3x);
  split(p0.y, g.p1y, g.p2y, g.p3y, out.p1y, out.p2y, out.p3y);
  return out;
}

const char *programName(Program::Kind kind) {
  switch (kind) {
  case Program::Kind::Follow: return "follow";
  case Program::Kind::Scan: return "scan";
  default: return "idle";
  }
}

} // namespace

const char *faultName(Fault f) {
  switch (f) {
  case Fault::None: return "None";
  case Fault::Duration: return "Duration";
  case Fault::Range: return "Range";
  case Fault::Slew: return "Slew";
  case Fault::Accel: return "Accel";
  case Fault::Join: return "Join";
  case Fault::Accuracy: return "Accuracy";
  case Fault::Late: return "Late";
  case Fault::Shape: return "Shape";
  }
  return "Unknown";
}

Mirror::Plant nominalPlant(Profile profile) {
  return Mirror::nominal(profile == Profile::Lifted ? Protocol::Limits::LIFTED_FILTER_HZ_MAX
                                                    : Protocol::Limits::BASELINE_FILTER_HZ);
}

// How far the command of an unmodelled profile leads the mirror: the
// nominal plant's lag; 0 when the calibration models the plant.
uint32_t leadOf(const CalibrationInput &calibration, Profile profile) {
  const int p = profile == Profile::Lifted ? 1 : 0;
  for (const auto &eye : calibration.plants[p])
    for (const Mirror::Plant &axis : eye)
      if (!axis.ideal())
        return 0;
  const Mirror::Plant n = nominalPlant(profile);
  double c[Mirror::MAX_ORDER + 1];
  Mirror::inverse(n, c);
  return uint32_t(std::ceil(c[1] + std::max(0.0f, n.delay_us)));
}

LaneConfig laneConfig(const CalibrationInput &calibration, Profile profile, int e,
                      double quality, bool scanTurns) {
  LaneConfig c;
  c.quality = quality;
  c.scan_turns = scanTurns;
  c.eye = e ? Eye::R : Eye::L;
  c.model = calibration.eyes[e];
  c.geometry = calibration.geometry;
  const int p = profile == Profile::Lifted ? 1 : 0;
  c.limits = calibration.limits[p][e];
  c.plant[0] = calibration.plants[p][e][0];
  c.plant[1] = calibration.plants[p][e][1];
  c.spread[0] = calibration.spreads[e][0];
  c.spread[1] = calibration.spreads[e][1];
  c.nominal[0] = c.nominal[1] = nominalPlant(profile);
  c.blend_periods = calibration.blendPeriods;
  // The controller's brakes (firmware Motion.cpp, Guard.cpp).
  c.brake.shaped = profile == Profile::Lifted;
  c.brake.clamp_d = calibration.controllerRange[e];
  c.brake.decel_d_per_us2 = double(L::ACCELERATION_D_PER_MS2) / 1e6;
  for (int k = 0; k < 2; k++) {
    const Mirror::Plant &a = calibration.plants[1][e][k];
    if (c.brake.shaped)
      c.brake.run_us[k] = Mirror::shapedBrake(a.resonance_hz, a.q).run_us;
  }
  return c;
}

void applyMirrors(const ::Calibration::Mirror (&m)[2], CalibrationInput &c) {
  uint16_t lifted = L::LIFTED_FILTER_HZ_MAX;
  for (const ::Calibration::Mirror &record : m)
    lifted = std::min(lifted, record.filter.profile_hz[size_t(Profile::Lifted)]);
  const uint16_t settings[PROFILES] = {L::BASELINE_FILTER_HZ, lifted};
  for (int e = 0; e < 2; e++) {
    for (int p = 0; p < PROFILES; p++) {
      c.plants[p][e][0] = Mirror::plant(m[e], m[e].x, settings[p]);
      c.plants[p][e][1] = Mirror::plant(m[e], m[e].y, settings[p]);
    }
    c.spreads[e][0] = Mirror::spread(m[e].x);
    c.spreads[e][1] = Mirror::spread(m[e].y);
    const float range = m[e].voltage_limit * L::D_PER_VOLT;
    if (range < c.controllerRange[e])
      c.controllerRange[e] = int16_t(range);
    for (auto &profile : c.limits)
      if (range < profile[e].range_d)
        profile[e].range_d = int16_t(range);
    Limits &l = c.limits[size_t(Profile::Lifted)][e];
    l.headroom_d = ::Calibration::headroomD(m[e], l.range_d, L::NEUTRAL_BIAS);
  }
}

struct Stream::Inbox {
  // `input` names the meter input it counts; a later input of the same
  // nonzero `key` may supersede it.
  struct Item {
    std::function<void(Planner &)> command;
    const char *input = nullptr;
    uint64_t key = 0;
  };
  std::mutex mtx;
  std::condition_variable cv;
  std::deque<Item> queue;
  bool stopping = false;
  bool closed = false;

  void post(std::function<void(Planner &)> command, const char *input = nullptr, uint64_t key = 0) {
    {
      std::scoped_lock lk(mtx);
      if (closed)
        return;
      queue.push_back({std::move(command), input, key});
    }
    cv.notify_one();
  }

  // Takes what the controller sent, which waits behind no input.
  std::deque<Item> replies() {
    std::scoped_lock lk(mtx);
    const auto first = std::stable_partition(queue.begin(), queue.end(),
                                             [](const Item &i) { return i.input != nullptr; });
    std::deque<Item> taken(std::make_move_iterator(first), std::make_move_iterator(queue.end()));
    queue.erase(first, queue.end());
    return taken;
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
    uint64_t mirrorFrom;
    std::vector<MirrorSample> mirror;
    // The head this packet continues.
    uint64_t replacement = 0;
    // Send order on its lane.
    uint64_t sent = 0;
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
    std::vector<MirrorSample> mirror;
  };

  struct TimingJob {
    std::atomic<bool> done{false};
    std::optional<ScanTiming> timing;
  };

  struct LaneCtl {
    std::unique_ptr<Lane> lane;
    std::unique_ptr<Lane> snapshot;
    // Recalibrated since the snapshot was taken: restoring the snapshot
    // takes the recalibration again.
    bool recalibrated = false;
    // The first trigger key planned on the path the snapshot precedes.
    uint64_t snapshotKey = 0;
    Program program;
    // The program last applied, kept when a new one is refused.
    Program applied;
    bool requested = false;
    std::optional<Reference> prepared;
    Fault preparedFault = Fault::None;
    std::vector<Track> retracks;
    std::optional<Prefix> prefix;
    std::deque<Outgoing> outbox;
    // Packets whose ACK was lost, or refused for following one, in order;
    // a STATE asked after `lostSinceNs` tells which the controller holds.
    std::vector<Outgoing> lost;
    int64_t lostSinceNs = 0;
    // When the first of `lost` was sent.
    int64_t lostSentNs = 0;
    // Packets sent, and the latest of them acknowledged.
    uint64_t sends = 0, acked = 0;
    // End of the latest segment sent.
    uint64_t sentEndUs = 0;
    std::deque<RefEntry> refs;
    uint32_t inFlight = 0;
    bool headInFlight = false;
    uint64_t headReplacement = 0;
    bool replan = false, reapply = false, recalibrate = false;
    // The reported mirror: the lane's plant under the written command.
    Response response;
    // The response under the plant a pending recalibration brings, warmed
    // on the written command before the replan's deadline starts.
    Response next;
    bool resync = true;
    int64_t resyncSinceNs = 0;
    // What started the resync, for the restart's log line.
    std::string resyncWhy = "start";
    // The resync is a HALT's: the caller stopped the lane, nothing faulted.
    bool halted = false;
    // Controller times the lane was off its plan: from a resync until the
    // restart's first command.
    std::deque<std::pair<uint64_t, uint64_t>> offPlan;
    // The pose the controller holds, from its ACK or STATE.
    std::optional<Point16> rest;
    uint32_t playing = 0, tail = 0, free = L::LANE_SEGMENTS;
    bool braking = false;
    uint32_t refusals = 0;
    // A controller brake from `t0` whose rest pose a STATE asked for after
    // `reportedNs` gives; `hold` when the lane stopped where it was.
    struct Brake {
      uint64_t t0;
      bool hold;
      int64_t reportedNs;
    };
    std::optional<Brake> brake;
    // Braked to rest on a planner fault until `retryAtNs`.
    bool faulted = false;
    int64_t retryAtNs = 0, retriedAtNs = 0, backoffNs = RETRY_FIRST_NS;
    // Packets continuing a head the controller refused for a retry are
    // refused with it.
    uint64_t replacement = 0;
    std::optional<uint64_t> retried;
    // The last send before a head was refused as late.
    uint64_t refusedThrough = 0;
    // Programs accepted, and the timing of the one drawn now.
    uint64_t revision = 0;
    // Largest |command| per axis, d, among the segments planned since the
    // program was accepted.
    Vec2 commandPeak;
    std::optional<ScanTiming> timing;
    // The drawn scan's timing, computed off the planner thread.
    std::shared_ptr<TimingJob> timingJob;
    // Every segment queued for sending, as the latest replacement left them.
    std::deque<SentSegment> written;
  };

  // A replacement planned on copies of the lanes: the first fault, its lane
  // (-1: both) and the offending visit.
  struct Trial {
    Fault fault = Fault::None;
    int lane = -1;
    int32_t index = -1;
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
    uint32_t jumpUs = 0;
    Bound jumpBound = Bound::None;
    double strayRad = -1;
    uint64_t requestId = 0;
    uint32_t occurrence = 0;
    uint32_t slot = ExposureEvent::UNLABELLED, program = ExposureEvent::UNLABELLED;
    bool skipped = false;
    // Sooner after a camera's previous close than UNPACED_US, the camera's
    // readout unset.
    bool unpaced = false;
    // A repeating trigger that may fire only while its lanes are on path.
    bool onPath = false;
    // It fires through a transfer: its residual is from the path asked for.
    bool through = false;
    // Its record arrived while it was still queued or in flight.
    bool recorded = false;
    uint32_t settleUs = 0;
    bool hasRef[2] = {false, false};
    Reference ref[2];
    // A raster visit's sweep tolerance per eye, d.
    double sweepToleranceD[2] = {0, 0}, reach[2] = {1, 1};
    uint64_t update[2] = {0, 0};
    std::string calibrationId;
    uint32_t commandLeadUs = 0;
    Profile profile = Profile::Baseline;
    Vec2 lag[2];
  };

  struct TrackEntry {
    TrackInput input;
    uint64_t update;
  };
  // Where the samples moved inward were measured, by update, for the records
  // that draw them.
  std::map<uint64_t, Track> shiftedFrom;
  static constexpr size_t SHIFTED_KEPT = 256;

  // A repeating exposure: slot k opens at anchorUs + k * everyUs.
  struct Repeat {
    ExposeRequest request;
    uint64_t anchorUs = 0;
    uint32_t nextSlot = 0;
    // Its first slot opens no earlier.
    uint64_t fromUs = 0;
    // Triggers scheduled and not dropped since.
    uint32_t issued = 0;
    // Its lanes were on their path at a slot, and have not faulted since.
    bool started = false;
    // A trigger of it went to the controller: until then a slot it is too
    // late for is passed over, and it starts at the next.
    bool sent = false;
  };

  Stream &s;
  LaneCtl lanes[2];
  // Guard clamps per lane since the stream started: ticks and largest excess, d.
  uint64_t clampTicks[2] = {0, 0};
  int32_t clampWorstD[2] = {0, 0};
  CalibrationInput calibration;
  std::map<uint32_t, TrackEntry> tracks;

  std::unique_ptr<Tour> tour;
  bool touring = false, repeat = false, visitsRequested = false;
  Jumps jumps;
  // Only track updates are pending: a touring replan binds them into the
  // planned visits and keeps the tour's timing.
  bool retrackOnly = false;
  std::vector<VisitRequest> visitTable;
  uint64_t visitGen = 0;
  size_t rotation = 0;

  std::vector<Trigger> triggerPlan;
  // Skipped visits, reported once the replan can no longer change them.
  std::vector<Trigger> skips;
  PerCamera readout{};
  PerCamera lastClose{};
  // A follow or scan replaced the tour and is not applied yet: a refusal at
  // its splice resumes the tour.
  bool resumable = false;
  std::deque<Trigger> triggerQueue; // on the controller, IDs from queueBase
  uint32_t queueBase = 0;
  bool triggerInFlight = false;
  // First ID the chunk in flight replaces on the controller, and its
  // triggers: they open as queued unless its reply refuses them.
  uint32_t inFlightFirst = 0;
  std::vector<Trigger> inFlight;
  std::map<uint32_t, Trigger> fired;
  // Triggers whose record came before they left the queue.
  std::set<uint32_t> recordedEarly;
  uint64_t nextKey = 1;
  std::map<uint64_t, Repeat> repeats;

  Profile profile = Profile::Baseline;
  int64_t grantedNs = 0;
  uint32_t leadUs;
  double planCostUs = 0;
  // Cost of the trials of requests the next replan applies.
  double trialCostUs = 0;
  // A tour replan's cost varies with the visits it searches: its estimate
  // decays slowly.
  double tourCostUs = 0;
  // What a touring replan that only binds track samples takes, µs.
  double bindCostUs = 2000;
  // The next binding starts no sooner than this.
  int64_t bindAtNs = 0;
  std::optional<int64_t> headStamp;
  uint64_t headEndUs = 0;
  // What a trial took, decaying slowly: the queues are drawn past it first.
  double trialEstimateUs = 0;
  struct VisitTrial {
    std::unique_ptr<Lane> left, right;
    std::vector<Visit> visits;
    bool repeat = false;
    Jumps jumps;
    double now = 0;
    uint32_t lead = 0;
    Trial result;
    double costUs = 0;
    std::atomic<bool> done{false};
  };
  struct PendingVisits {
    std::vector<VisitRequest> list;
    bool repeat = false;
    Jumps jumps;
    std::shared_ptr<VisitTrial> job;
  };
  std::optional<PendingVisits> pendingVisits;
  // The newest list asked for while one is on trial.
  std::function<void()> nextVisits;

  void dropVisits() {
    pendingVisits.reset();
    nextVisits = nullptr;
  }
  // A calibration waiting for what the lanes draw under it.
  struct Recalibration {
    CalibrationInput calibration;
    Profile profile;
    LaneConfig lanes[2];
    uint64_t visitGen = 0;
    std::vector<VisitRequest> visits;
    std::vector<std::array<Reference, 2>> aims;
    Program programs[2];
    Reference refs[2];
    std::atomic<bool> done{false};
  };
  std::shared_ptr<Recalibration> recalibration;
  // A truncation from ID 0 is on its way to learn the controller's queue.
  bool triggerResync = false;
  // A replan that recalibrates a lane brakes it under the old plant and
  // starts the new one: its own, longer, estimate.
  double recalibrateCostUs = RECALIBRATE_COST_US;
  PlanningMetrics planning;
  double planningSumUs = 0;
  // The longest recent gap between services, decaying, µs.
  double stallUs = 0;
  int64_t pacedNs = 0;
  // The longest recent wait for a SEGMENTS reply, or for a STATE to tell
  // what a lost one left queued, decaying, µs: the queues are not topped
  // up past a head through it.
  double replyUs = 0;
  int64_t repliedNs = 0;
  int64_t restartedNs = 0, restartAtNs = 0, restartBackoffNs = 0;
  // Underruns of a tour whose services lag past the deepest reserve, each
  // within RESTART_CLEAN_NS of the one before.
  int starvedTours = 0, restartsInRow = 0;
  int64_t starvedNs = 0;
  bool started = false, halting = false, enabled = false;
  bool stateInFlight = false, stateWanted = false;
  int64_t lastStateNs = 0, lastStateSentNs = 0, lastProbeNs = 0;
  std::optional<Packet::State> state;
  bool hostStale = false;

  explicit Planner(Stream &stream) : s(stream), leadUs(stream.options_.leadUs) {
    for (int e = 0; e < 2; e++)
      lanes[e].lane = std::make_unique<Lane>(config(e));
    rebuildTour();
  }

  // ---- configuration --------------------------------------------------------

  LaneConfig config(int e) const {
    return laneConfig(calibration, profile, e, jumps.quality, !touring);
  }

  void rebuildTour() {
    Lane &left = *lanes[0].lane, &right = *lanes[1].lane;
    const PerCamera busy = tour ? tour->busy() : PerCamera{};
    tour = std::make_unique<Tour>(left, right);
    tour->setReadout(readout);
    tour->setJumps(jumps);
    tour->seed(busy);
  }

  void setReadout(const PerCamera &us) {
    readout = us;
    tour->setReadout(us);
  }

  void pace(Trigger &t) {
    for (unsigned c = 0; c < CAMERAS; c++) {
      if (!(t.cameras & (1u << c)) || readout[c])
        continue;
      if (lastClose[c] && t.openUs >= lastClose[c] && t.openUs < lastClose[c] + UNPACED_US)
        t.unpaced = true;
      lastClose[c] = std::max(lastClose[c], t.openUs + t.pulseUs);
    }
  }

  // Mirror behind command on a constant-velocity path, per d axis.
  Vec2 lagOf(int e) const { return lanes[e].lane->lag(); }

  // How far ahead a trigger is queued. It waits for no plan: a lead raised
  // for a slow one is not its own.
  uint32_t triggerLead() const { return s.options_.leadUs; }

  uint32_t commandLead() const { return leadOf(calibration, profile); }

  // A window's command span: from one command lead before it opens to its
  // close, through which the command holds.
  Window commandWindow(uint64_t open, uint32_t pulse) const {
    return {open - std::min<uint64_t>(open, commandLead()), open + pulse};
  }

  // Mirror time from which a command written from command time t changes
  // the reported mirror: t plus this; t itself where the mirror reported is
  // a plant's response to the command.
  uint64_t mirrorLead(int e) const {
    const Lane &lane = *lanes[e].lane;
    return forwarded(e) ? 0 : lane.earliest() - lane.tail().t_us + commandLead();
  }

  // The reported mirror is a plant's response to the command: the record's
  // on a compensated lane, the nominal one on an uncompensated lane.
  bool forwarded(int e) const {
    const Lane &lane = *lanes[e].lane;
    return lane.judged() || lane.modelled();
  }

  // The command written for time t, the lane's rest before any.
  Vec2 writtenAt(int e, double t) const {
    const LaneCtl &l = lanes[e];
    if (l.written.empty()) {
      const Point16 p = l.lane->tail().p;
      return {double(p.x), double(p.y)};
    }
    return commandAt(l.written, t);
  }

  // Readies `next` for each lane about to recalibrate.
  void warmRecalibrated() {
    for (int e = 0; e < 2; e++) {
      LaneCtl &l = lanes[e];
      if (!l.recalibrate)
        continue;
      const LaneConfig c = config(e);
      const Lane probe(c);
      l.next.reset();
      if (!(probe.judged() || probe.modelled()) || !s.clock_.valid())
        continue;
      l.next.configure(probe.modelled() ? c.plant : c.nominal, L::TICK_US, MIRROR_STEP_US);
      const uint64_t t = uint64_t(std::max(0.0, now()));
      l.next.sample(t, t + MIRROR_STEP_US, WARM_US, [&](double u) { return writtenAt(e, u); });
    }
  }

  // Where the lane means the mirror to be: the path its plant inverse
  // draws; on an uncompensated lane, the command one nominal lag late.
  Vec2 intendedMirror(int e, double tMirror) {
    return lanes[e].lane->mirror(tMirror - commandLead());
  }

  // The reported mirror path on the grid within [from, until): the plant's
  // tilt under `command(t)`, which covers the past as sent (`forwarded`);
  // otherwise the intended path.
  template <class Command>
  std::vector<MirrorSample> reportedMirror(int e, uint64_t from, uint64_t until, uint64_t changed,
                                           Command command) {
    LaneCtl &l = lanes[e];
    if (forwarded(e) && !l.response.configured()) {
      const LaneConfig c = config(e);
      l.response.configure(l.lane->modelled() ? c.plant : c.nominal, L::TICK_US, MIRROR_STEP_US);
    }
    std::vector<MirrorSample> out;
    if (!forwarded(e) || !l.response.configured()) {
      out = sampleMirror(from, until, [&](double t) { return intendedMirror(e, t); });
    } else {
      for (const auto &[t, y] : l.response.sample(from, until, WARM_US, command, changed))
        out.push_back({t, y});
      l.response.forget(from > KEEP_US ? from - KEEP_US : 0);
    }
    for (MirrorSample &m : out)
      m.planned = intendedMirror(e, double(m.tUs));
    return out;
  }

  int64_t hostNow() const { return s.host_.nowNs(); }
  double elapsedUs(int64_t fromNs) const { return double(hostNow() - fromNs) / 1e3; }
  double now() const { return s.clock_.toController(hostNow()); }

  uint32_t depth(int e) const {
    return lanes[e].program.kind == Program::Kind::Scan && !touring
               ? s.options_.periodicDepthUs
               : s.options_.trackedDepthUs;
  }

  // The planner serviced the lanes at `host`.
  void paced(int64_t host) {
    if (pacedNs) {
      const double gap = double(host - pacedNs) / 1e3;
      stallUs = std::max(gap, stallUs * std::exp2(-double(host - pacedNs) / STALL_HALF_LIFE_NS));
    }
    pacedNs = host;
  }

  // Work from `start` that the queues were drawn past is no stall, unless
  // it took longer than `costUs`.
  void drawnPast(int64_t start, double costUs) {
    if (elapsedUs(start) <= costUs)
      pacedNs = hostNow();
  }

  void replied(int64_t sent, int64_t host) {
    replyUs = std::max(double(host - sent) / 1e3, replyDelayUs(host));
    repliedNs = host;
  }

  double replyDelayUs(int64_t host) const {
    return replyUs * std::exp2(-double(host - repliedNs) / STALL_HALF_LIFE_NS);
  }

  double reserveUs() const {
    return std::min(std::max(stallUs + replyDelayUs(hostNow()), double(s.options_.reserveUs)) * STALL_MARGIN,
                    STALL_MAX_US);
  }

  // A lane is topped up once its queue ends within this of now, and filled
  // a quarter of its depth past it, at least to its depth.
  uint64_t lowWaterUs(int e) const {
    return std::max<uint64_t>(depth(e) - depth(e) / 4, s.options_.leadUs + uint64_t(reserveUs()));
  }

  uint64_t fillUs(int e) const {
    return std::max<uint64_t>(depth(e), lowWaterUs(e) + depth(e) / 4);
  }

  bool active(int e) const {
    return touring || lanes[e].program.kind != Program::Kind::Idle;
  }

  // The plan ends at rest past everything the controller holds: a brake
  // may pass through zero velocity at a segment boundary before it settles,
  // and a splice must still replace what was sent.
  bool resting(int e) const {
    Lane &lane = *lanes[e].lane;
    const Tail &tail = lane.tail();
    return !tail.join.moving() && tail.t_us >= lanes[e].sentEndUs &&
           lane.landing(double(tail.t_us)) <= tail.t_us;
  }

  // Whether lane `e` draws on from its tail: not from behind the lead,
  // where only a replan's splice may start it again, nor resting idle or
  // faulted.
  bool drawsOn(int e, double n) const {
    const LaneCtl &l = lanes[e];
    if (l.resync || double(l.lane->tail().t_us) < n + leadUs)
      return false;
    return !resting(e) || (active(e) && !l.faulted);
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
    return trackFrom(id, entry.input, s.clock_, commandLead());
  }

  uint64_t anchorUs(int64_t hostNs) const {
    return anchorFrom(hostNs, s.clock_, commandLead());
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
    for (auto &l : lanes) {
      if (l.lane)
        l.lane->setScanTurns(true);
      clearFault(l);
      l.replan = l.reapply = true;
      retrackOnly = false;
    }
  }

  void setPrograms(uint8_t eyes, const Program (&programs)[2]) {
    dropVisits();
    double expected = 0;
    for (int e = 0; e < 2; e++)
      if ((eyes & (1 << e)) && programs[e].prepared)
        expected += programs[e].prepared->drawUs;
    if (const Trial t = timed([&] { return tryPrograms(eyes, programs); }, expected); t.fault != Fault::None)
      return refuse(t);
    resumable |= touring;
    endTour(eyes);
    for (int e = 0; e < 2; e++) {
      if (!(eyes & (1 << e)))
        continue;
      lanes[e].program = programs[e];
      lanes[e].requested = true;
      lanes[e].retracks.clear();
      clearFault(lanes[e]);
      lanes[e].replan = lanes[e].reapply = true;
      retrackOnly = false;
    }
  }

  // The lanes fly the old calibration while the shapes they draw are found
  // under the new one, off this thread.
  void setCalibration(CalibrationInput c) {
    recalibration.reset();
    const auto shaped = [](const auto &x) { return x.shape.kind != Shape::Kind::None; };
    if (!std::any_of(std::begin(lanes), std::end(lanes),
                     [&](const LaneCtl &l) { return shaped(l.program); }) &&
        !(touring && std::any_of(visitTable.begin(), visitTable.end(), shaped)))
      return calibrate(std::move(c));
    auto job = std::make_shared<Recalibration>();
    job->profile = profile;
    job->visitGen = visitGen;
    if (touring)
      job->visits = visitTable;
    for (const VisitRequest &v : job->visits)
      job->aims.push_back({referenceOf(v), referenceOf(v)});
    for (int e = 0; e < 2; e++) {
      job->lanes[e] = laneConfig(c, profile, e, jumps.quality, !touring);
      job->programs[e] = lanes[e].program;
      job->refs[e] = referenceOf(lanes[e].program);
    }
    job->calibration = std::move(c);
    recalibration = job;
    s.host_.background([job] {
      const uint64_t generation = job->calibration.generation;
      const uint32_t lead = leadOf(job->calibration, job->profile);
      for (int e = 0; e < 2; e++) {
        const Lane lane(job->lanes[e]);
        for (size_t i = 0; i < job->visits.size(); i++)
          if (job->visits[i].eyes & (1 << e))
            job->visits[i].drawn[e] =
                drawnBy(lane, job->aims[i][size_t(e)], job->visits[i], lead, generation, job->profile);
        Program &p = job->programs[e];
        if (p.shape.kind != Shape::Kind::None &&
            lane.closest(job->refs[e], p.fastestPeriodUs) == Fault::None)
          p.prepared = Program::Prepared{generation, job->profile, job->refs[e].shape};
      }
      job->done.store(true, std::memory_order_release);
    });
  }

  void foundShapes() {
    if (!recalibration || !recalibration->done.load(std::memory_order_acquire))
      return;
    const auto job = std::move(recalibration);
    recalibration.reset();
    const uint64_t generation = job->calibration.generation;
    if (touring && visitGen == job->visitGen && !job->visits.empty())
      visitTable = std::move(job->visits);
    // A program set since then came with its shape.
    for (int e = 0; e < 2; e++)
      if (auto &p = lanes[e].program.prepared; p && p->generation < generation)
        p = job->programs[e].prepared;
    calibrate(std::move(job->calibration));
  }

  void calibrate(CalibrationInput c) {
    calibration = std::move(c);
    for (auto &l : lanes) {
      clearFault(l);
      l.recalibrate = l.replan = l.reapply = true;
      retrackOnly = false;
    }
  }

  // Whether what a call or a recalibration found holds: it may have been
  // found for a calibration the lanes are about to take.
  template <class T> bool holds(const T &found) const {
    return found.generation >= calibration.generation && found.profile == profile;
  }

  // Work expected to take `costUs` holds the planner: the queues are drawn
  // to their depth, and past that work and a stall's reserve, first.
  // Whether they could be.
  bool drawPast(double costUs) {
    if (anyHead())
      return false;
    paced(hostNow());
    const double n = now();
    refill(n);
    extend(n, uint64_t(n) + std::max(lowWaterUs(0), lowWaterUs(1)) + uint64_t(costUs));
    for (int e = 0; e < 2; e++)
      if (!lanes[e].resync)
        enqueue(e, lanes[e].lane->take(), false);
    flush();
    return true;
  }

  void setProfile(Profile p) {
    if (p == profile)
      return;
    profile = p;
    {
      std::scoped_lock lk(s.configMtx_);
      s.profile_ = p;
    }
    {
      std::scoped_lock lk(s.metricsMtx_);
      s.metrics_.profile = p;
    }
    for (auto &l : lanes) {
      clearFault(l);
      l.recalibrate = l.replan = l.reapply = true;
      retrackOnly = false;
    }
  }

  static void retrack(LaneCtl &l, const Track &measured) {
    const auto it = std::find_if(l.retracks.begin(), l.retracks.end(),
                                 [&](const Track &t) { return t.id == measured.id; });
    if (it == l.retracks.end())
      l.retracks.push_back(measured);
    else
      *it = measured;
  }

  // Whether the lanes take a sample of track `id`, its coast shortened.
  Trial takes(uint32_t id, Track &measured) const {
    // Every lane brakes the coast within its range, since either may follow
    // the track later; only a lane following it now refuses it.
    Trial t;
    for (int e = 0; e < 2 && t.fault == Fault::None; e++) {
      const LaneCtl &l = lanes[e];
      const std::optional<Lane> fresh =
          l.recalibrate ? std::optional<Lane>(config(e)) : std::nullopt;
      const Lane &lane = fresh ? *fresh : *l.lane;
      const Fault f = lane.coast(measured);
      if (follows(e, id))
        t = {f, e, -1};
      // A shape drawn on the track brakes within the range too: the coast
      // is shortened for it.
      for (const auto &[shape, index] : shapesOn(e, id, lane))
        if (t.fault == Fault::None)
          if (const Fault g = lane.coast(measured, shape); g != Fault::None)
            t = {g, e, index};
    }
    if (t.fault != Fault::None)
      return t;
    return tryTrack(measured);
  }

  // Whether every lane following track `id` reaches the sample's position.
  bool reaches(uint32_t id, const Track &measured) const {
    for (int e = 0; e < 2; e++)
      if (follows(e, id) && lanes[e].lane->leavesRange({Target::tracked(measured)}))
        return false;
    return true;
  }

  // A sample the lanes refuse for its range, moved the least back toward
  // where the sample before it has taken them that they take: along one axis
  // where that is enough, at its own velocity, or else held still; false when
  // they take neither.
  bool inward(uint32_t id, Track &measured, const Track &before) const {
    const Vec2 back = before.at(double(measured.t_ref_us)) - measured.direction;
    for (const Vec2 velocity : {measured.velocity, Vec2{}})
      for (const Vec2 axes : {Vec2{1, 0}, Vec2{0, 1}, Vec2{1, 1}}) {
        Track in = measured, out = measured;
        in.velocity = out.velocity = velocity;
        in.direction = measured.direction + Vec2{axes.x * back.x, axes.y * back.y};
        if (takes(id, in).fault != Fault::None)
          continue;
        if (takes(id, out).fault == Fault::None)
          in = out;
        while (peak(out.direction - in.direction) > SHIFT_RESOLUTION_RAD) {
          Track mid = out;
          mid.direction = (in.direction + out.direction) / 2.0;
          (takes(id, mid).fault == Fault::None ? in : out) = mid;
        }
        measured = in;
        return true;
      }
    return false;
  }

  void setTrack(uint32_t id, TrackInput input, uint64_t update) {
    const bool first = !tracks.count(id);
    Track measured = track(id, {input, update});
    Trial t = takes(id, measured);
    // A sample at a position the lanes reach whose path or shape would leave
    // the range is drawn where they still take it, or else held back (the
    // previous measurement stays), rather than refused.
    const bool shifted = t.fault == Fault::Range && !first && reaches(id, measured);
    if (shifted) {
      count(&Metrics::trackShifts);
      const Track original = measured;
      if (!inward(id, measured, track(id, tracks[id]))) {
        std::scoped_lock lk(s.configMtx_);
        s.tracks_[id] = tracks[id].input;
        return;
      }
      t = {};
      input.direction = measured.direction;
      input.velocity = measured.velocity;
      shiftedFrom[update] = original;
      if (shiftedFrom.size() > SHIFTED_KEPT)
        shiftedFrom.erase(shiftedFrom.begin());
    }
    input.maxAgeUs = measured.max_age_us;
    if (shifted) {
      std::scoped_lock lk(s.configMtx_);
      s.tracks_[id] = input;
    }
    if (t.fault != Fault::None) {
      std::scoped_lock lk(s.configMtx_);
      if (first)
        s.tracks_.erase(id);
      else
        s.tracks_[id] = tracks[id].input;
      return refuse(t);
    }
    tracks[id] = {input, update};
    if (touring) {
      for (const VisitRequest &v : visitTable)
        if (v.aim.track == id) {
          // A first sample brings the visits waiting for it into the tour.
          const bool pending = std::any_of(std::begin(lanes), std::end(lanes),
                                           [](const LaneCtl &l) { return l.replan; });
          retrackOnly = !first && (!pending || retrackOnly);
          for (auto &l : lanes) {
            retrack(l, measured);
            l.replan = l.reapply = true;
          }
          return;
        }
      return;
    }
    for (auto &l : lanes)
      if (l.program.kind != Program::Kind::Idle && l.program.aim.track == id) {
        retrack(l, measured);
        l.replan = true;
        // A program applied before its track existed aims at its fallback.
        l.reapply |= first;
      }
  }

  // A visit list is tried on copies of the lanes off this thread, which
  // goes on drawing the running program meanwhile; the list on trial is
  // finished, then the newest one asked for since is tried.
  void setVisits(std::vector<VisitRequest> list, bool repeatTour, Jumps tourJumps) {
    for (size_t i = 0; i < list.size(); i++)
      if (list[i].shape.invalid())
        return refuse({Fault::Shape, -1, int32_t(i)});
    if (std::any_of(std::begin(lanes), std::end(lanes),
                    [](const LaneCtl &l) { return l.resync || l.recalibrate; })) {
      dropVisits();
      return acceptVisits(std::move(list), repeatTour, tourJumps);
    }
    if (pendingVisits) {
      nextVisits = [this, list = std::move(list), repeatTour, tourJumps] { setVisits(list, repeatTour, tourJumps); };
      return;
    }
    auto job = std::make_shared<VisitTrial>();
    job->left = std::make_unique<Lane>(*lanes[0].lane);
    job->right = std::make_unique<Lane>(*lanes[1].lane);
    job->left->isolate();
    job->right->isolate();
    for (Lane *lane : {job->left.get(), job->right.get()}) {
      lane->setQuality(tourJumps.quality);
      lane->setScanTurns(false);
    }
    job->jumps = tourJumps;
    job->visits = visitsOf(list, 0, repeatTour);
    job->repeat = repeatTour;
    job->now = now();
    job->lead = leadUs + uint32_t(planCostUs);
    pendingVisits = PendingVisits{std::move(list), repeatTour, tourJumps, job};
    s.host_.background([job, &host = s.host_] {
      const int64_t start = host.nowNs();
      job->result = tryVisits(*job->left, *job->right, job->now, job->lead, job->visits, job->repeat,
                              job->jumps);
      job->costUs = double(host.nowNs() - start) / 1e3;
      job->done.store(true, std::memory_order_release);
    });
  }

  void triedVisits() {
    if (!pendingVisits || !pendingVisits->job->done.load(std::memory_order_acquire))
      return;
    PendingVisits pending = std::move(*pendingVisits);
    pendingVisits.reset();
    planning.trialMaxUs = std::max(planning.trialMaxUs, pending.job->costUs);
    // The trial planned the tour the replan restarts: its cost leads that replan.
    tourCostUs = std::max(tourCostUs, 1.5 * pending.job->costUs);
    lanes[0].lane->adopt(*pending.job->left);
    lanes[1].lane->adopt(*pending.job->right);
    const auto next = std::exchange(nextVisits, nullptr);
    if (pending.job->result.fault == Fault::None)
      acceptVisits(std::move(pending.list), pending.repeat, pending.jumps);
    else if (!next)
      refuse(pending.job->result);
    if (next)
      next();
  }

  // Whether the tour flies as planned: nothing asks its lanes to plan again
  // but track samples.
  bool flying() const {
    return touring && repeat && !visitTable.empty() &&
           std::none_of(std::begin(lanes), std::end(lanes), [&](const LaneCtl &l) {
             return l.resync || l.faulted || l.recalibrate || (l.replan && !retrackOnly);
           });
  }

  // An edit of a repeating tour in flight goes on behind the visits planned.
  // Any other list starts at the lanes' next splice: one with more visits
  // brings in a target, new or back from a lost track, which waits for none.
  void acceptVisits(std::vector<VisitRequest> list, bool repeatTour, Jumps tourJumps) {
    const bool succeeds = flying() && repeatTour && !list.empty() && list.size() <= visitTable.size();
    visitTable = std::move(list);
    jumps = tourJumps;
    if (tour)
      tour->setJumps(jumps);
    for (auto &l : lanes)
      if (l.lane) {
        l.lane->setQuality(jumps.quality);
        l.lane->setScanTurns(false);
      }
    resumable = false;
    visitGen++;
    rotation = 0;
    if (succeeds) {
      tour->succeed(rotatedVisits());
      return newTour();
    }
    visitsRequested = true;
    repeat = repeatTour;
    touring = !visitTable.empty();
    for (auto &l : lanes) {
      l.program = {};
      l.retracks.clear();
      clearFault(l);
      l.replan = l.reapply = true;
      retrackOnly = false;
    }
  }

  void newTour() {
    for (LaneCtl &l : lanes) {
      l.applied = {};
      l.revision++;
      l.commandPeak = {};
      l.timing.reset();
      l.timingJob.reset();
    }
  }

  // The first open of a request issued now.
  uint64_t firstOpen(const ExposeRequest &r) {
    if (r.atNs)
      return uint64_t(std::max(0.0, s.clock_.toController(*r.atNs)));
    const double n = now();
    uint64_t land = uint64_t(n) + leadUs;
    for (int e = 0; e < 2; e++)
      if (eyesOf(r.cameras) & (1 << e))
        land = std::max(land, lanes[e].lane->landing(n + leadUs) + commandLead());
    return land + r.afterSettleUs;
  }

  void expose(const ExposeRequest &r, uint64_t requestId) {
    if (r.everyUs) {
      Repeat repeat{r};
      // The lanes were on their path for another such request already.
      repeat.started = r.throughTransfers &&
                       std::any_of(repeats.begin(), repeats.end(), [&](const auto &other) {
                         return other.second.started && other.second.request.cameras == r.cameras;
                       });
      for (const uint64_t replaced : r.replaces)
        cancelExposure(replaced, HANDOVER_US);
      // Triggers kept from replaced requests still fire.
      for (const Trigger &t : triggerPlan)
        if ((t.cameras & r.cameras) && !repeats.count(t.requestId))
          repeat.fromUs = std::max(repeat.fromUs, t.openUs + t.pulseUs + readoutOf(t.cameras & r.cameras));
      repeats[requestId] = std::move(repeat);
      return;
    }
    Trigger t;
    t.key = nextKey++;
    t.cameras = r.cameras;
    t.pulseUs = r.pulseUs;
    t.requestId = requestId;
    t.slot = r.slot;
    t.program = r.program;
    t.openUs = firstOpen(r);
    schedule(std::move(t));
  }

  // Queues `t` unless it overlaps another trigger of its cameras or opens
  // too soon, which is reported in its exposure record.
  bool schedule(Trigger t) {
    stamp(t);
    for (const Trigger &other : triggerPlan)
      if ((other.cameras & t.cameras) &&
          t.openUs < other.openUs + other.pulseUs + readoutOf(other.cameras & t.cameras) &&
          other.openUs < t.openUs + t.pulseUs + readoutOf(other.cameras & t.cameras)) {
        failLocally(t, Status::Overlap);
        return false;
      }
    if (t.openUs < uint64_t(now()) + triggerLead()) {
      failLocally(t, Status::Late);
      return false;
    }
    const Window command = commandWindow(t.openUs, t.pulseUs);
    for (int e = 0; e < 2; e++)
      if (eyesOf(t.cameras) & (1 << e)) {
        lanes[e].lane->expose(command);
        if (violates(e, command)) {
          lanes[e].replan = true;
          retrackOnly = false;
        }
      }
    insertTrigger(std::move(t));
    return true;
  }

  uint64_t readoutOf(uint8_t cameras) const {
    uint64_t us = 0;
    for (unsigned c = 0; c < CAMERAS; c++)
      if (cameras & (1u << c))
        us = std::max(us, readout[c]);
    return us;
  }

  // Whether every lane of `cameras` has landed `settleUs` before the window
  // opens and stays on that piece through it; nullopt while a lane's plan
  // does not reach its opening yet. A tour plans further moves behind its
  // tail: its plan reaches the close. `through` asks only for lanes that fly.
  std::optional<bool> onPath(uint8_t cameras, uint64_t open, uint32_t pulse, uint32_t settleUs,
                             bool through) {
    const Window w = commandWindow(open, pulse);
    for (int e = 0; e < 2; e++) {
      if (!(eyesOf(cameras) & (1 << e)))
        continue;
      LaneCtl &l = lanes[e];
      Lane &lane = *l.lane;
      if (l.resync)
        return std::nullopt;
      if (!active(e) && resting(e))
        continue;
      if (l.faulted)
        return false;
      if ((touring ? w.close_us : w.open_us) > lane.tail().t_us)
        return std::nullopt;
      if (through)
        continue;
      const uint64_t landed = std::max(lane.landing(double(w.open_us)), lane.landing(double(w.close_us)));
      if (landed + settleUs > w.open_us)
        return false;
    }
    return true;
  }

  void scheduleRepeats(double n) {
    if (!s.clock_.valid())
      return;
    // As far as the motion they fire on is planned: a stall that motion
    // outlasts drops no slot.
    const uint64_t horizon = std::max({REPEAT_HORIZON_US, fillUs(0), fillUs(1)});
    for (auto it = repeats.begin(); it != repeats.end();) {
      const uint64_t id = it->first;
      Repeat &r = it->second;
      const ExposeRequest &q = r.request;
      if (!r.anchorUs)
        r.anchorUs = firstOpen(q) + (q.atNs ? 0 : TRIGGER_FREEZE_US);
      while (!q.count || r.issued < q.count) {
        const uint64_t open = r.anchorUs + uint64_t(r.nextSlot) * q.everyUs;
        if (double(open) >= n + horizon)
          break;
        if (double(open) < now() + triggerLead() || open < r.fromUs) {
          r.nextSlot++;
          continue;
        }
        if (!q.always) {
          const std::optional<bool> ok = onPath(q.cameras, open, q.pulseUs, q.afterSettleUs, r.started);
          if (!ok)
            break;
          r.started = *ok && q.throughTransfers;
          if (!*ok) {
            r.nextSlot++;
            continue;
          }
        }
        Trigger t;
        t.key = nextKey++;
        t.cameras = q.cameras;
        t.pulseUs = q.pulseUs;
        t.requestId = id;
        t.occurrence = r.nextSlot++;
        t.slot = q.slot;
        t.program = q.program;
        t.openUs = open;
        t.onPath = !q.always;
        t.through = r.started;
        t.settleUs = q.afterSettleUs;
        if (schedule(std::move(t)))
          r.issued++;
      }
      const bool pending = std::any_of(triggerPlan.begin(), triggerPlan.end(),
                                       [&](const Trigger &t) { return t.requestId == id; });
      it = q.count && r.issued >= q.count && !pending ? repeats.erase(it) : std::next(it);
    }
  }

  // Drops repeating triggers not yet frozen that a new plan takes off path;
  // their requests schedule further slots in their place.
  void pruneOffPath() {
    const double cut = now() + leadUs + TRIGGER_FREEZE_US;
    for (auto it = triggerPlan.begin(); it != triggerPlan.end();) {
      if (!it->onPath || double(it->openUs) < cut ||
          onPath(it->cameras, it->openUs, it->pulseUs, it->settleUs, it->through).value_or(true)) {
        ++it;
        continue;
      }
      if (auto r = repeats.find(it->requestId); r != repeats.end() && r->second.issued)
        r->second.issued--;
      it = triggerPlan.erase(it);
    }
  }

  // Drops the triggers of `cameras` (or of request `requestId`) that are
  // not frozen on the controller yet, `keptUs` past the freeze.
  template <class Match> void dropTriggers(Match match, bool report, uint32_t keptUs = 0) {
    const double cut = now() + leadUs + TRIGGER_FREEZE_US + keptUs;
    for (auto it = triggerPlan.begin(); it != triggerPlan.end();) {
      if (double(it->openUs) < cut || !match(*it)) {
        ++it;
        continue;
      }
      if (report)
        failLocally(*it, Status::Cancelled);
      it = triggerPlan.erase(it);
    }
  }

  void cancelExposure(uint64_t requestId, uint32_t keptUs = 0) {
    repeats.erase(requestId);
    dropTriggers([&](const Trigger &t) { return t.requestId == requestId; }, false, keptUs);
  }

  // Whether motion already planned breaks a new exposure window: a tracked
  // aim may take a sample up inside it, and on an ideal plant the planned
  // segments may stray from the path by more than the exposed tolerance.
  bool violates(int e, const Window &w) {
    LaneCtl &l = lanes[e];
    if (touring || l.program.aim.track)
      return true;
    Lane &lane = *l.lane;
    if (lane.modelled())
      return false;
    const uint64_t planned = std::min(w.close_us, lane.tail().t_us);
    const double tolerance = lane.config().tolerance.exposed_d;
    const auto &history = lane.history();
    auto g = history.begin();
    for (uint64_t t = w.open_us; t < planned; t += WINDOW_STEP_US) {
      while (g != history.end() && g->t_us + g->segment.duration_us <= t)
        ++g;
      if (g == history.end())
        break;
      if (g->t_us > t)
        continue;
      const Sample q = evaluate(g->p0, g->segment, float(t - g->t_us));
      const Vec2 path = lane.at(double(t));
      if (std::max(std::fabs(q.x - path.x), std::fabs(q.y - path.y)) > tolerance)
        return true;
    }
    return false;
  }

  void stamp(Trigger &t) const {
    t.calibrationId = calibration.id;
    t.commandLeadUs = commandLead();
    t.profile = profile;
    for (int e = 0; e < 2; e++)
      t.lag[e] = lagOf(e);
  }

  void insertTrigger(Trigger t) {
    pace(t);
    auto it = std::upper_bound(triggerPlan.begin(), triggerPlan.end(), t.openUs,
                               [](uint64_t open, const Trigger &x) { return open < x.openUs; });
    if (it != triggerPlan.begin() && std::prev(it)->openUs >= t.openUs)
      t.openUs = std::prev(it)->openUs + 1;
    it = triggerPlan.insert(it, std::move(t));
    for (++it; it != triggerPlan.end() && it->openUs <= std::prev(it)->openUs; ++it)
      it->openUs = std::prev(it)->openUs + 1;
  }

  void halt() {
    dropVisits();
    endTour(0);
    resumable = false;
    skips.clear();
    for (auto &l : lanes) {
      l.program = {};
      l.retracks.clear();
      clearFault(l);
      l.replan = l.reapply = false;
    }
    repeats.clear();
    sendHalt();
  }

  // A tour moves both lanes together, so halting one ends it.
  void haltLane(int e) {
    endTour(0);
    resumable = false;
    LaneCtl &l = lanes[e];
    l.program = {};
    l.retracks.clear();
    clearFault(l);
    l.replan = l.reapply = true;
    retrackOnly = false;
    const uint8_t camera = camerasOf(uint8_t(1 << e));
    for (auto it = repeats.begin(); it != repeats.end();)
      it = it->second.request.cameras & camera ? repeats.erase(it) : std::next(it);
    dropTriggers([&](const Trigger &t) { return (t.cameras & camera) != 0; }, true);
  }

  void hold(uint8_t eyes) {
    Program programs[2];
    const double n = now();
    for (int e = 0; e < 2; e++) {
      if (!(eyes & (1 << e)))
        continue;
      const Tail &tail = lanes[e].lane->tail();
      const Vec2 pose = s.clock_.valid() && started
                            ? intendedMirror(e, n)
                            : Vec2{double(tail.p.x), double(tail.p.y)};
      programs[e].kind = Program::Kind::Follow;
      programs[e].aim.target = Target::code(pose);
    }
    setPrograms(eyes, programs);
  }

  // ---- controller events ----------------------------------------------------

  // Ends the sent path with the brake the controller ran from `t0`, landing
  // on `rest` from its ACK or STATE, and the intended mirror path with it.
  void endWithBrake(int e, uint64_t t0, Point16 rest, bool hold) {
    const Vec2 lag = lagOf(e);
    std::scoped_lock lk(s.ringMtx_);
    auto &ring = s.ring_[e];
    if (ring.empty() || t0 < ring.front().tUs)
      return;
    while (ring.size() > 1 && ring.back().tUs >= t0)
      ring.pop_back();
    SentSegment &last = ring.back();
    // Ring segments from here on change below.
    const uint64_t kept = last.tUs;
    const uint64_t end = last.tUs + last.segment.duration_us;
    const uint32_t seq = last.seq;
    Vec2 p, v;
    Point16 p0;
    if (t0 < end) {
      const Sample q = evaluate(last.p0, last.segment, float(t0 - last.tUs));
      p = {q.x, q.y};
      v = {q.vx, q.vy};
      if (t0 > last.tUs) {
        last.segment = head(last.p0, last.segment, uint16_t(t0 - last.tUs));
        p0 = last.segment.p3();
      } else {
        p0 = last.p0;
        ring.pop_back();
      }
    } else {
      const Segment &g = last.segment;
      p0 = g.p3();
      p = {double(p0.x), double(p0.y)};
      if (t0 - end <= L::TICK_US)
        v = {3.0 * (g.p3x - g.p2x) / g.duration_us, 3.0 * (g.p3y - g.p2y) / g.duration_us};
    }
    if (hold)
      v = {0, 0};
    const bool lifted = profile == Profile::Lifted;
    const double pk[2] = {p.x, p.y}, vk[2] = {v.x, v.y}, rk[2] = {double(rest.x), double(rest.y)};
    BrakeAxis axes[2];
    for (int k = 0; k < 2; k++) {
      double T = 0;
      if (lifted) {
        const Mirror::Plant &plant = calibration.plants[size_t(Profile::Lifted)][e][k];
        if (vk[k] != 0)
          T = Mirror::shapedBrake(plant.resonance_hz, plant.q).half_us;
      } else if (vk[k] * (rk[k] - pk[k]) > 0) {
        T = 2 * (rk[k] - pk[k]) / vk[k];
      }
      axes[k] = {pk[k], vk[k], rk[k], std::round(T), !lifted};
    }
    std::vector<double> bounds;
    for (const BrakeAxis &a : axes)
      for (double b = 0; b < a.T;) {
        b = std::min(a.T, b + UINT16_MAX);
        bounds.push_back(b);
      }
    std::sort(bounds.begin(), bounds.end());
    bounds.erase(std::unique(bounds.begin(), bounds.end()), bounds.end());
    if (bounds.empty())
      bounds.push_back(1);
    // The controller clamps its brake to the range it rests within.
    const auto bound = [&](double start, double end) {
      return std::max({double(lanes[e].lane->config().limits.range_d), std::fabs(start), std::fabs(end)});
    };
    const double bx = bound(p.x, rest.x), by = bound(p.y, rest.y);
    double from = 0;
    for (double to : bounds) {
      Segment g = hermite(axes, from, to);
      g.p1x = int16_t(std::clamp<double>(g.p1x, -bx, bx));
      g.p2x = int16_t(std::clamp<double>(g.p2x, -bx, bx));
      g.p3x = int16_t(std::clamp<double>(g.p3x, -bx, bx));
      g.p1y = int16_t(std::clamp<double>(g.p1y, -by, by));
      g.p2y = int16_t(std::clamp<double>(g.p2y, -by, by));
      g.p3y = int16_t(std::clamp<double>(g.p3y, -by, by));
      if (to == bounds.back()) {
        g.p3x = rest.x;
        g.p3y = rest.y;
      }
      ring.push_back({seq, t0 + uint64_t(from), p0, g});
      p0 = g.p3();
      from = to;
    }
    {
      auto &w = lanes[e].written;
      while (!w.empty() && w.back().tUs >= kept)
        w.pop_back();
      for (const SentSegment &g : ring)
        if (g.tUs >= kept)
          w.push_back(g);
    }
    auto &mirror = s.mirror_[e];
    const bool judged = forwarded(e);
    const uint64_t changes = judged ? t0 : t0 + uint64_t(std::max(0.0, std::min(lag.x, lag.y)));
    while (!mirror.empty() && mirror.back().tUs >= changes)
      mirror.pop_back();
    double tail = std::max(0.0, std::max(lag.x, lag.y)) * (judged ? 4 : 1);
    if (lanes[e].lane->modelled())
      for (const Mirror::Plant &a : config(e).plant)
        tail = std::max(tail, Mirror::settleUs(a));
    const uint64_t settled = t0 + uint64_t(from + tail);
    const std::vector<MirrorSample> braked =
        judged ? reportedMirror(e, changes, settled + MIRROR_STEP_US, t0,
                                [&](double t) { return commandAt(ring, t); })
               : sampleMirror(changes, settled + MIRROR_STEP_US, [&](double t) {
                   return Vec2{commandAt(ring, t - lag.x).x, commandAt(ring, t - lag.y).y};
                 });
    mirror.insert(mirror.end(), braked.begin(), braked.end());
  }

  void sendHalt() {
    halting = true;
    const int64_t sent = hostNow();
    auto inbox = s.inbox_;
    s.link_->halt([inbox, sent, &host = s.host_](Controller::Result<Packet::HaltAck> &&r) {
      const int64_t received = host.nowNs();
      inbox->post([r = std::move(r), sent, received](Planner &p) {
        p.onHalt(r, sent, received);
      });
    });
  }

  void onHalt(const Controller::Result<Packet::HaltAck> &r, int64_t sent, int64_t received) {
    if (!r.ok() && r.response.failure == Failure::Lost)
      return sendHalt();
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
      retire(queueBase + uint32_t(i), triggerQueue[i]);
    triggerPlan.clear();
    triggerQueue.clear();
    queueBase = r.ack.tail_id;
    for (int e = 0; e < 2; e++) {
      LaneCtl &l = lanes[e];
      l.outbox.clear();
      l.snapshot.reset();
      l.prefix.reset();
      l.sentEndUs = 0;
      l.tail = r.ack.tail_seq[e];
      l.rest = Point16{r.ack.x[e], r.ack.y[e]};
      l.brake.reset();
      endWithBrake(e, r.ack.now, *l.rest, false);
      l.resync = true;
      l.halted = true;
      l.resyncSinceNs = received;
    }
    stateWanted = true;
  }

  void markResync(int e, const std::string &why) {
    LaneCtl &l = lanes[e];
    if (!l.resync) {
      VERBOSE("Motion lane %d resync: %s", e, why.c_str());
      l.resyncWhy = why;
      if (s.clock_.valid()) {
        const uint64_t n = uint64_t(std::max(0.0, now()));
        l.offPlan.push_back({n, UINT64_MAX});
        withdrawVisits(camerasOf(uint8_t(1 << e)), n);
      }
    }
    l.resync = true;
    l.halted = false;
    l.resyncSinceNs = hostNow();
    l.outbox.clear();
    l.lost.clear();
    l.snapshot.reset();
    l.prefix.reset();
    l.rest.reset();
    stateWanted = true;
  }

  // `asked`: when the STATE was requested, or received for a push. A STATE
  // asked for before the latest relayed grant does not override it.
  void onState(const Packet::State &st, int64_t asked, int64_t received, bool pushed) {
    state = st;
    lastStateNs = received;
    enabled = st.enabled != 0;
    if (enabled && st.profile <= uint8_t(Profile::Lifted) && asked >= grantedNs)
      setProfile(Profile(st.profile));
    for (int e = 0; e < 2; e++) {
      LaneCtl &l = lanes[e];
      l.playing = st.lanes[e].playing_seq;
      l.braking = st.lanes[e].flags & Packet::LANE_BRAKING;
      if (!l.inFlight) {
        l.tail = st.lanes[e].tail_seq;
        l.free = st.lanes[e].free;
      }
      if (!l.inFlight)
        l.rest = Point16{st.lanes[e].x, st.lanes[e].y};
      if (l.brake && l.rest && !l.braking && asked > l.brake->reportedNs) {
        endWithBrake(e, l.brake->t0, *l.rest, l.brake->hold);
        l.brake.reset();
      }
      if (!enabled && !l.resync)
        markResync(e, "controller disabled");
      else if (!pushed && !l.lost.empty() && !l.inFlight && asked > l.lostSinceNs)
        reconcile(e, st.lanes[e]);
    }
    {
      std::scoped_lock lk(s.metricsMtx_);
      Metrics &m = s.metrics_;
      m.enabled = enabled;
      m.maxLoopGapUs = std::max(m.maxLoopGapUs, st.max_loop_gap_us);
      m.tickJitterUs = std::max(m.tickJitterUs, st.tick_jitter_us);
      m.maxLateWriteUs = std::max(m.maxLateWriteUs, st.max_late_write_us);
      for (int e = 0; e < 2; e++)
        m.envelopePeak[e] = std::max(m.envelopePeak[e], st.envelope_peak[e]);
    }
    if (pushed)
      fault("disarm", -1, "controller disarmed itself", st.disarm);
  }

  static uint32_t lastSeq(const Outgoing &o) {
    return o.firstSeq + uint32_t(o.segments.size()) - 1;
  }

  // The lost packets the controller holds end where its queue ends; the
  // rest are sent again while they still start ahead of the lead. A lost
  // head the controller never took goes back to the lane before its splice.
  void reconcile(int e, const Packet::LaneStatus &st) {
    LaneCtl &l = lanes[e];
    replied(l.lostSentNs, hostNow());
    std::vector<Outgoing> lost = std::move(l.lost);
    l.lost.clear();
    size_t held = 0;
    for (size_t i = lost.size(); i-- > 0;) {
      const Point16 end = lost[i].segments.back().p3();
      if (lastSeq(lost[i]) + 1 == st.tail_seq && end.x == st.x && end.y == st.y) {
        held = i + 1;
        break;
      }
    }
    for (size_t i = 0; i < held; i++)
      record(e, lost[i]);
    if (held && lost.front().head) {
      l.snapshot.reset();
      leadUs = s.options_.leadUs;
    }
    if (held == lost.size())
      return;
    const Outgoing &next = lost[held];
    if (next.firstSeq == st.tail_seq && double(next.tStart) > now() + leadUs) {
      l.outbox.insert(l.outbox.begin(), std::make_move_iterator(lost.begin() + long(held)),
                      std::make_move_iterator(lost.end()));
      return;
    }
    if (!held && next.head && l.snapshot) {
      unwrite(e, next.tStart);
      restore(e);
      dropPlanned(e);
      l.snapshot.reset();
      l.outbox.clear();
      rebuildTour();
      for (int k = 0; k < 2; k++)
        if (k == e || touring)
          lanes[k].replan = lanes[k].reapply = true;
      retrackOnly = false;
      return;
    }
    markResync(e, "lost segments");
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
                     [inbox, host, &clock = s.host_](Controller::Response &&r) {
                       const int64_t received = clock.nowNs();
                       inbox->post([r = std::move(r), host, received](Planner &p) {
                         p.stateInFlight = false;
                         p.count(&Metrics::statePackets);
                         if (!r.ok() || r.payload.size() != sizeof(Packet::State))
                           return;
                         Packet::State st;
                         std::memcpy(&st, r.payload.data(), sizeof st);
                         p.s.clock_.add(host, received, st.now);
                         p.onState(st, host, received, false);
                       });
                     },
                     Controller::Patience::Motion);
  }

  void onFault(const Packet::Fault &f, int64_t received) {
    FaultRecord rec;
    rec.source = FaultRecord::Source::Controller;
    rec.kind = Protocol::Names::fault(f.kind);
    rec.lane = f.lane < Packet::LANES ? f.lane : -1;
    rec.count = f.count;
    rec.atUs = f.at;
    rec.atNs = s.clock_.toHost(double(f.at));
    rec.seq = f.seq;
    rec.value = f.value;
    using K = Packet::FaultKind;
    if (K(f.kind) == K::Clamp && rec.lane >= 0) {
      clampTicks[rec.lane] += f.count;
      clampWorstD[rec.lane] = std::max(clampWorstD[rec.lane], f.value);
      metricsAdd(&Metrics::clamps, f.count);
      char detail[96];
      std::snprintf(detail, sizeof detail, "%c eye · %llu ticks clamped · worst %.3f V past the envelope",
                    "LR"[rec.lane], (unsigned long long)clampTicks[rec.lane],
                    clampWorstD[rec.lane] / double(L::D_PER_VOLT));
      rec.detail = detail;
    }
    publish(rec);
    switch (K(f.kind)) {
    case K::Underrun:
      count(&Metrics::underruns);
      if (rec.lane >= 0) {
        // Planned past the fault: the controller lacked what was sent;
        // short of it: the planner fell behind.
        const LaneCtl &l = lanes[rec.lane];
        WARN("Motion underrun on lane %c: planned %.1f ms past it, %zu packets with a lost "
             "reply, %u in flight, service gap %.1f ms, reply wait %.1f ms, reserve %.1f ms",
             "LR"[rec.lane], (double(l.lane->tail().t_us) - double(f.at)) / 1e3, l.lost.size(),
             l.inFlight, stallUs / 1e3, replyDelayUs(received) / 1e3, reserveUs() / 1e3);
        markResync(rec.lane, "underrun");
        lanes[rec.lane].brake = LaneCtl::Brake{f.at, false, received};
      }
      starvedTour(received);
      break;
    case K::LateSplice:
      if (rec.lane >= 0)
        markResync(rec.lane, "late splice");
      break;
    case K::LateTick:
      for (int e = 0; e < 2; e++)
        markResync(e, rec.kind);
      break;
    default:
      break;
    }
  }

  // ---- planning -------------------------------------------------------------

  bool anyInFlight() const {
    return lanes[0].inFlight || lanes[1].inFlight;
  }

  bool anyHead() const {
    return lanes[0].headInFlight || lanes[1].headInFlight;
  }

  // A tour replans on what its heads would leave: never while a head it
  // would follow is still unsent, or a refusal of that head would restore
  // a lane that already holds it.
  bool tourHeadQueued() const {
    if (!touring)
      return false;
    for (const LaneCtl &l : lanes)
      for (const Outgoing &out : l.outbox)
        if (out.head)
          return true;
    return false;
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
    if (late.count && host - late.sinceNs > LATE_REPORT_NS)
      reportLate();
    reportSkips(n);
    retryFaulted(host);
    scheduleRepeats(n);
    const bool resyncing = (lanes[0].resync && active(0)) || (lanes[1].resync && active(1));
    if (resyncing)
      restart(host);
    // A replan starts on queues holding a stall's reserve, so one that
    // overruns its estimate keeps the previous plan flying.
    else if ((lanes[0].replan || lanes[1].replan) && !(binds() && host < bindAtNs) &&
             !anyInFlight() && !tourHeadQueued() &&
             lanes[0].lost.empty() && lanes[1].lost.empty() && (holding(reserveUs()) || !keepFed())) {
      syncTriggers();
      replan();
    }
    else if ((!lanes[0].replan && !lanes[1].replan) || retrackOnly)
      topUp();
    pruneOffPath();
    flush();
    syncTriggers();
    timeDue();
    foundShapes();
    triedVisits();
    sampleDepth(n);
  }

  void timeDue() {
    for (LaneCtl &l : lanes)
      if (l.timingJob && l.timingJob->done.load(std::memory_order_acquire)) {
        l.timing = l.timingJob->timing;
        l.timingJob.reset();
      }
  }

  void startTiming(LaneCtl &l, const Reference &ref) {
    auto job = std::make_shared<TimingJob>();
    l.timingJob = job;
    s.host_.background([job, config = l.lane->config(), ref, lead = commandLead(),
                 asked = l.program.shape, fastest = l.program.fastestPeriodUs.has_value(),
                 rule = SweepRule{l.program.sweepToleranceD}] {
      if (ScanTiming t; scanTiming(Lane(config), ref, asked, lead, fastest, rule, t) == Fault::None)
        job->timing = t;
      job->done.store(true, std::memory_order_release);
    });
  }

  void restart(int64_t host) {
    if (anyInFlight() || triggerInFlight)
      return;
    for (int e = 0; e < 2; e++) {
      const LaneCtl &l = lanes[e];
      if (!l.resync || !active(e))
        continue;
      if (lastStateNs <= l.resyncSinceNs || !state || !enabled || l.braking ||
          l.playing != l.tail || !l.rest) {
        stateWanted = true;
        return;
      }
    }
    // A restart after a halt is the caller's: it neither waits nor counts.
    bool halted = true;
    for (int e = 0; e < 2; e++)
      if (lanes[e].resync && active(e))
        halted = halted && lanes[e].halted;
    if (!halted) {
      if (host < restartAtNs)
        return;
      const bool again = host - restartedNs < RESTART_CLEAN_NS;
      restartBackoffNs = again ? std::clamp(restartBackoffNs * 2, RESTART_FIRST_NS, RESTART_MAX_NS) : 0;
      restartsInRow = again ? restartsInRow + 1 : 1;
      restartedNs = host;
      restartAtNs = host + restartBackoffNs;
    }
    if (!halted) {
      std::string why;
      for (int e = 0; e < 2; e++)
        if (lanes[e].resync && active(e) && !lanes[e].halted)
          why += std::string(why.empty() ? "" : ", ") + "LR"[e] + " " + lanes[e].resyncWhy;
      WARN("Motion restart after %s (backoff %.0f ms)", why.c_str(), double(restartBackoffNs) / 1e6);
      if (touring && restartsInRow >= RESTARTED_TOURS) {
        fault("restart", -1, "the tour restarted " + std::to_string(restartsInRow) + " times in a row after " + why,
              restartsInRow);
        endTour(0);
        restartsInRow = 0;
      }
    }
    const double n = now();
    for (int e = 0; e < 2; e++) {
      LaneCtl &l = lanes[e];
      if (!l.resync || !active(e))
        continue;
      const uint64_t t0 = uint64_t(std::ceil(n)) + leadUs;
      if (!l.offPlan.empty() && l.offPlan.back().second == UINT64_MAX)
        l.offPlan.back().second = t0;
      while (!l.offPlan.empty() && l.offPlan.front().second + RING_KEEP_US < t0)
        l.offPlan.pop_front();
      l.lane = std::make_unique<Lane>(config(e));
      l.response.reset();
      l.outbox.clear();
      l.prefix.reset();
      l.snapshot.reset();
      l.lane->reset(*l.rest, t0, l.tail);
      l.sentEndUs = 0;
      l.resync = false;
      l.recalibrate = false;
      l.refusals = 0;
      if (!l.halted)
        count(&Metrics::restarts);
      l.halted = false;
    }
    rebuildTour();
    for (auto &l : lanes)
      l.replan = l.reapply = true;
    retrackOnly = false;
    replan();
  }

  // What the lane draws of the program, found here only when the input did
  // not bring it for the current calibration and profile.
  Reference prepare(int e, Fault &f) const {
    const LaneCtl &l = lanes[e];
    return l.recalibrate ? preparedOf(l.program, Lane(config(e)), f)
                         : preparedOf(l.program, *l.lane, f);
  }

  Reference preparedOf(const Program &program, const Lane &lane, Fault &f) const {
    Reference ref = referenceOf(program);
    f = Fault::None;
    if (ref.shape.kind == Shape::Kind::None)
      return ref;
    const auto &p = program.prepared;
    if (p && holds(*p))
      ref.shape = p->shape;
    else
      f = lane.closest(ref, program.fastestPeriodUs);
    return ref;
  }

  // ---- trials -----------------------------------------------------------------

  // A trial plans what the replan applying it will: its cost is the
  // replan's lead.
  // `expectedUs` is what the trial was measured to cost elsewhere.
  template <class F> Trial timed(F trial, double expectedUs = 0) {
    const double reserve = 2 * std::max(trialEstimateUs, expectedUs);
    const bool drawn = drawPast(reserve);
    const int64_t start = hostNow();
    const Trial t = trial();
    if (drawn)
      drawnPast(start, reserve);
    const double cost = elapsedUs(start);
    trialEstimateUs = std::max(cost, trialEstimateUs * 0.9);
    planning.trialMaxUs = std::max(planning.trialMaxUs, cost);
    if (t.fault == Fault::None)
      trialCostUs = std::max(trialCostUs, cost);
    return t;
  }

  void refuse(const Trial &t) {
    std::optional<uint64_t> kept;
    if (t.lane >= 0)
      kept = lanes[size_t(t.lane)].revision;
    fault("plan", t.lane, faultName(t.fault), int32_t(t.fault), 0, t.index, kept);
  }

  // Each program from where the next replan would splice it, through its
  // landing and one period.
  Trial tryPrograms(uint8_t eyes, const Program (&programs)[2]) const {
    const double n = now();
    for (int e = 0; e < 2; e++) {
      const LaneCtl &l = lanes[e];
      const Program &p = programs[e];
      if (!(eyes & (1 << e)) || p.kind == Program::Kind::Idle)
        continue;
      if (l.resync || l.recalibrate) {
        const Lane fresh(config(e));
        Fault f = Fault::None;
        const Reference ref = preparedOf(p, fresh, f);
        if (f == Fault::None && fresh.leavesRange(ref))
          f = Fault::Range;
        if (f != Fault::None)
          return {f, e, -1};
        continue;
      }
      Lane lane(*l.lane);
      lane.setScanTurns(true);
      uint64_t at = 0;
      if (lane.splice(uint64_t(n), leadUs + uint32_t(planCostUs), at) != Fault::None)
        continue;
      Fault f = Fault::None;
      const Reference ref = preparedOf(p, lane, f);
      if (f == Fault::None)
        f = lane.follow(ref, at);
      if (f == Fault::None)
        f = lane.extend(lane.landing(double(at)) +
                        std::min<uint64_t>(ref.shape.period(), CHECK_SPAN_US) + HEAD_HORIZON_US);
      if (f != Fault::None)
        return {f, e, -1};
    }
    return {};
  }

  // Whether lane `e` aims at track `id`, now or in the tour.
  bool follows(int e, uint32_t id) const {
    if (touring)
      return std::any_of(visitTable.begin(), visitTable.end(), [&](const VisitRequest &v) {
        return (v.eyes & (1 << e)) && v.aim.track == id;
      });
    const LaneCtl &l = lanes[size_t(e)];
    return l.program.kind != Program::Kind::Idle && l.program.aim.track == id;
  }

  // The shapes lane `e` draws on track `id`, as drawn, with the index of
  // the visit drawing each: its tour's visits, or its program (-1).
  std::vector<std::pair<Shape, int32_t>> shapesOn(int e, uint32_t id, const Lane &lane) const {
    std::vector<std::pair<Shape, int32_t>> out;
    if (touring) {
      for (size_t i = 0; i < visitTable.size(); i++) {
        const VisitRequest &v = visitTable[i];
        if ((v.eyes & (1 << e)) && v.aim.track == id && v.shape.kind != Shape::Kind::None)
          out.push_back({drawnOf(v, e).shape, int32_t(i)});
      }
      return out;
    }
    const LaneCtl &l = lanes[e];
    if (l.program.kind == Program::Kind::Idle || l.program.aim.track != id)
      return out;
    Fault f = Fault::None;
    const Reference ref = preparedOf(l.program, lane, f);
    if (f == Fault::None && ref.shape.kind != Shape::Kind::None)
      out.push_back({ref.shape, -1});
    return out;
  }

  // Each reference aiming at the measured track, from the measurement on.
  Trial tryTrack(const Track &measured) const {
    for (int e = 0; e < 2; e++) {
      const LaneCtl &l = lanes[e];
      const auto check = [&](const Lane &lane) -> Trial {
        if (touring) {
          for (size_t i = 0; i < visitTable.size(); i++) {
            const VisitRequest &v = visitTable[i];
            if (!(v.eyes & (1 << e)) || v.aim.track != measured.id)
              continue;
            // Its shape as drawn, where the track was sampled and where its
            // coast ends.
            const Shape shape = drawnOf(v, e).shape;
            Track end = measured;
            end.direction = measured.at(double(measured.t_ref_us) + measured.max_age_us +
                                        measured.brake_us / 2.0);
            for (const Track &t : {measured, end})
              if (lane.leavesRange({Target::tracked(t), shape}))
                return {Fault::Range, e, int32_t(i)};
          }
          return {};
        }
        if (l.program.kind == Program::Kind::Idle || l.program.aim.track != measured.id)
          return {};
        Fault f = Fault::None;
        Reference ref = preparedOf(l.program, lane, f);
        ref.target = Target::tracked(measured);
        if (f == Fault::None && lane.leavesRange(ref))
          f = Fault::Range;
        return {f, e, -1};
      };
      const Trial t = l.recalibrate ? check(Lane(config(e))) : check(*l.lane);
      if (t.fault != Fault::None)
        return t;
    }
    return {};
  }

  // The tour from where the next replan would splice it, until every visit
  // has been planned once.
  static Trial tryVisits(Lane &left, Lane &right, double n, uint32_t lead,
                         const std::vector<Visit> &visits, bool repeatTour, Jumps jumps) {
    uint64_t at[2] = {0, 0};
    if (left.splice(uint64_t(n), lead, at[0]) != Fault::None ||
        right.splice(uint64_t(n), lead, at[1]) != Fault::None)
      return {};
    const uint64_t from = std::max(at[0], at[1]);
    Tour tour(left, right);
    tour.setSearch(false);
    tour.setJumps(jumps);
    if (const Fault f = tour.start(visits, repeatTour, from); f != Fault::None)
      return {f, -1, -1};
    if (visits.empty())
      return {};
    // A repeating tour is tried through its second round: the first enters
    // from where the lanes are, later ones from its own last visit.
    constexpr uint64_t STEP_US = 10'000, LIMIT_US = 5'000'000;
    const size_t count = visits.size() * (repeatTour ? 2 : 1);
    for (uint64_t until = from + STEP_US; until < from + LIMIT_US; until += STEP_US) {
      if (const Fault f = tour.extend(until); f != Fault::None)
        return {f, -1, int32_t(offendingVisit(tour, visits, until - STEP_US))};
      const auto &planned = tour.planned();
      if (planned.size() >= count && planned[count - 1].window.close_us <= until)
        break;
    }
    return {};
  }

  // The first visit not finished before `from`.
  static uint32_t offendingVisit(const Tour &tour, const std::vector<Visit> &visits,
                                 uint64_t from) {
    for (const Exposure &x : tour.planned())
      if (x.window.close_us > from)
        return x.visit_id;
    return visits[tour.planned().size() % visits.size()].id;
  }

  // False when the lane refused its requested program and went back to the
  // snapshot taken before the splice.
  bool apply(int e, uint64_t at) {
    LaneCtl &l = lanes[e];
    // The command never leaves a window open at the splice, nor one of a
    // visit trigger kept: the new program starts at its close.
    for (const Window &w : l.lane->windows())
      if (w.open_us < at && w.close_us > at)
        at = w.close_us;
    for (const Trigger &t : triggerPlan)
      if (t.origin == ExposureRecord::Origin::Visit && (eyesOf(t.cameras) & (1 << e)))
        at = std::max(at, commandWindow(t.openUs, t.pulseUs).close_us);
    Fault f = l.preparedFault;
    Reference ref = l.prepared ? *l.prepared : referenceOf(l.program);
    l.prepared.reset();
    l.preparedFault = Fault::None;
    if (f == Fault::None)
      f = l.program.kind == Program::Kind::Idle ? (l.lane->hold(at), Fault::None)
                                                : l.lane->follow(ref, at);
    // The head a requested program is sent with must draw too, and so must
    // its landing and a period from where it is spliced now, as its call
    // checked from where it was then.
    if (f == Fault::None && l.requested && l.snapshot)
      f = l.lane->extend(at + HEAD_HORIZON_US);
    if (f == Fault::None && l.requested && l.snapshot && ref.shape.kind != Shape::Kind::None) {
      Lane ahead(*l.lane);
      f = ahead.extend(ahead.landing(double(at)) +
                       std::min<uint64_t>(ref.shape.period(), CHECK_SPAN_US) + HEAD_HORIZON_US);
    }
    if (f != Fault::None && l.requested && l.snapshot) {
      fault("plan", e, faultName(f), int32_t(f), 0, -1, l.revision);
      l.program = l.applied;
      *l.lane = *l.snapshot;
      l.requested = false;
      return false;
    }
    if (f != Fault::None) {
      l.lane->hold(at);
      planFailed(e, f);
    }
    if (l.requested || l.applied.kind != l.program.kind) {
      l.revision++;
      l.commandPeak = {};
    }
    l.timing.reset();
    l.timingJob.reset();
    if (l.program.kind == Program::Kind::Scan) {
      const auto &t = l.program.timed;
      if (t && holds(*t))
        l.timing = t->timing;
      else
        startTiming(l, ref);
    }
    l.applied = l.program;
    l.requested = false;
    l.refs.push_back({at, ref, updateOf(l.program.aim)});
    return true;
  }

  // Puts back the tour a refused replacement would have ended: both lanes
  // as before the splice, its triggers, and a restart on the next replan.
  void resumeTour(std::vector<Trigger> plan, std::vector<Trigger> skipped) {
    for (int e = 0; e < 2; e++) {
      LaneCtl &l = lanes[e];
      if (l.snapshot)
        restore(e);
      l.program = l.applied = {};
      l.requested = false;
    }
    triggerPlan = std::move(plan);
    skips = std::move(skipped);
    touring = true;
  }

  // The lane as its snapshot left it before the splice; a recalibration
  // taken since is unwritten and taken again on the next replan.
  void restore(int e) {
    LaneCtl &l = lanes[e];
    *l.lane = *l.snapshot;
    if (!l.recalibrated)
      return;
    if (l.prefix)
      unwrite(e, l.prefix->tStart);
    l.prefix.reset();
    l.recalibrate = true;
    l.recalibrated = false;
  }

  // Withdraws lane `e`'s visit triggers planned on the path its restore
  // dropped; one the controller may fire already flies off the lane's plan.
  void dropPlanned(int e) {
    LaneCtl &l = lanes[e];
    const uint8_t cameras = camerasOf(uint8_t(1 << e));
    const uint64_t frozen = uint64_t(std::max(0.0, now())) + leadUs + TRIGGER_FREEZE_US;
    for (std::vector<Trigger> *list : {&triggerPlan, &skips})
      list->erase(std::remove_if(list->begin(), list->end(),
                                 [&](const Trigger &t) {
                                   if (t.origin != ExposureRecord::Origin::Visit ||
                                       !(t.cameras & cameras) || t.key < l.snapshotKey)
                                     return false;
                                   if (!t.skipped && sent(t) && t.openUs < frozen) {
                                     l.offPlan.push_back({t.openUs, t.openUs + t.pulseUs});
                                     return false;
                                   }
                                   return true;
                                 }),
                  list->end());
  }

  // The old lane brakes at `at` and rests at least `bridgeUs` on: the queue
  // outlasts the next replan's splice.
  void recalibrate(int e, uint64_t at, uint64_t bridgeUs) {
    LaneCtl &l = lanes[e];
    l.lane->hold(at);
    const uint64_t lead = mirrorLead(e);
    l.lane->extend(std::max<double>(l.lane->landing(double(l.lane->earliest())) + REST_US,
                            double(at + bridgeUs)));
    Replacement braked = l.lane->take();
    Tail tail = l.lane->tail();
    // The fresh lane takes the brake's end at rest: a last control left a
    // unit off by the rounding would end the queue moving before the next head.
    if (!braked.segments.empty() && tail.join.moving()) {
      braked.segments.push_back({uint16_t(REST_SEGMENT_US), tail.p.x, tail.p.y, tail.p.x, tail.p.y,
                                 tail.p.x, tail.p.y});
      tail.t_us += REST_SEGMENT_US;
      tail.next_seq++;
    }
    uint64_t end = braked.t_start_us;
    for (const Segment &g : braked.segments)
      end += g.duration_us;
    write(l, braked);
    std::vector<MirrorSample> mirror =
        reportedMirror(e, braked.t_start_us + lead, end + lead, braked.t_start_us,
                       [&](double t) { return writtenAt(e, t); });
    l.response = std::move(l.next);
    l.next.reset();
    auto fresh = std::make_unique<Lane>(config(e));
    fresh->reset(tail.p, tail.t_us, tail.next_seq);
    l.lane = std::move(fresh);
    if (!braked.segments.empty()) {
      if (l.prefix) {
        l.prefix->segments.insert(l.prefix->segments.end(), braked.segments.begin(),
                                  braked.segments.end());
        l.prefix->mirror.insert(l.prefix->mirror.end(), mirror.begin(), mirror.end());
      } else {
        l.prefix = Prefix{braked.first_seq, braked.t_start_us, braked.p0,
                          std::move(braked.segments), std::move(mirror)};
      }
    }
    l.recalibrate = false;
    l.recalibrated = true;
  }


  std::vector<Visit> rotatedVisits() const { return visitsOf(visitTable, rotation, repeat); }

  // What eye `e` draws of visit `v`: as the call found it, or found again
  // here, once, after a recalibration.
  VisitRequest::Drawn drawnOf(const VisitRequest &v, int e) const {
    if (const auto &d = v.drawn[e]; d && holds(*d))
      return *d;
    return *(v.drawn[e] = drawnBy(Lane(config(e)), referenceOf(v), v, commandLead(),
                                  calibration.generation, profile));
  }

  static VisitRequest::Drawn drawnBy(const Lane &lane, Reference ref, const VisitRequest &v,
                                     uint32_t lead, uint64_t generation, Profile profile) {
    VisitRequest::Drawn d{generation, profile, v.shape, {}};
    if (v.shape.kind != Shape::Kind::None) {
      lane.closest(ref, v.turns());
      d.shape = ref.shape;
      scanTiming(lane, ref, v.shape, lead, v.fastest, v.sweepRule(), d.timing);
    }
    return d;
  }

  Reference referenceOf(const VisitRequest &v) const {
    const Target target = targetOf(v.aim);
    return {v.aim.track && target.kind != Target::Kind::Track ? unsampled(*v.aim.track) : target,
            v.shape, anchorUs(v.phaseAnchorNs)};
  }

  std::vector<Visit> visitsOf(const std::vector<VisitRequest> &table, size_t from,
                              bool repeatTour) const {
    std::vector<Visit> out;
    const size_t n = table.size();
    const size_t count = repeatTour ? n : (from < n ? n - from : 0);
    for (size_t k = 0; k < count; k++) {
      const size_t i = (from + k) % n;
      const VisitRequest &v = table[i];
      // A visit on a track waits for its first sample.
      if (v.aim.track && !tracks.count(*v.aim.track))
        continue;
      Visit visit;
      visit.id = uint32_t(i);
      visit.ref = {targetOf(v.aim), v.shape, anchorUs(v.phaseAnchorNs)};
      visit.eyes = v.eyes;
      visit.settle_us = v.settleUs;
      visit.dwell_us = v.dwellUs;
      visit.cameras = v.cameras;
      visit.pulse_us[1] = v.pulseUs[0];
      visit.pulse_us[2] = v.pulseUs[1];
      visit.code_period_us = v.codePeriodUs;
      visit.code_anchor_us =
          anchorFrom(v.codeAnchorNs ? v.codeAnchorNs : v.phaseAnchorNs, s.clock_);
      visit.deadline_us = v.deadlineUs;
      visit.free_phase = !v.phaseAnchorNs || (v.shape.kind == Shape::Kind::Raster && v.codePeriodUs);
      for (int e = 0; e < 2; e++)
        if (v.eyes & (1 << e)) {
          const VisitRequest::Drawn d = drawnOf(v, e);
          visit.shape[e] = d.shape;
          if (v.shape.kind == Shape::Kind::Raster && !d.timing.sweeps.empty())
            visit.sweep[e] = d.timing.sweeps[0];
        }
      out.push_back(visit);
    }
    return out;
  }

  // Drops visit triggers opening on the path replanned from `at`, but not
  // those the controller may fire before it hears; returns the visit index of the last
  // kept trigger of the current tour.
  // Drops visit triggers opening on the path replanned from `at`, but not
  // those the controller may fire before it hears; returns the visit index of the last
  // kept trigger of the current tour.
  // Whether `t` is on the controller's queue already: a sync may freeze
  // it before it could be withdrawn.
  bool sent(const Trigger &t) const {
    return std::any_of(triggerQueue.begin(), triggerQueue.end(),
                       [&](const Trigger &q) { return q.key == t.key; });
  }

  bool offPlanAt(int e, const EyeExposure &eye, const Trigger &t) const {
    const double close = double(eye.fallUs ? eye.fallUs : t.openUs + t.pulseUs);
    const double open = double(eye.riseUs ? eye.riseUs : t.openUs);
    for (const auto &[from, until] : lanes[e].offPlan)
      if (open < double(until) + t.commandLeadUs && close > double(from))
        return true;
    return false;
  }

  // A lane off its plan takes no tour exposure it can still withdraw.
  void withdrawVisits(uint8_t cameras, uint64_t n) {
    const uint64_t frozen = n + leadUs + TRIGGER_FREEZE_US;
    const auto sent = [&](const Trigger &t) {
      return std::any_of(triggerQueue.begin(), triggerQueue.end(),
                         [&](const Trigger &q) { return q.key == t.key; });
    };
    for (std::vector<Trigger> *list : {&triggerPlan, &skips})
      list->erase(std::remove_if(list->begin(), list->end(),
                                 [&](const Trigger &t) {
                                   return t.origin == ExposureRecord::Origin::Visit &&
                                          (t.cameras & cameras) &&
                                          t.openUs >= (sent(t) ? frozen : n);
                                 }),
                  list->end());
  }

  std::optional<size_t> dropVisitTriggers(uint64_t at) {
    reportLate();
    triggerReplacements++;
    const uint64_t cut = at + commandLead();
    // A trigger on the controller's queue is withdrawn by a sync that lands
    // up to a lead after the replan: one that may fire before stays.
    const uint64_t sentCut = std::max<uint64_t>(cut, at + leadUs + TRIGGER_FREEZE_US);
    const auto sent = [&](const Trigger &t) {
      return std::any_of(triggerQueue.begin(), triggerQueue.end(),
                         [&](const Trigger &q) { return q.key == t.key; });
    };
    std::optional<size_t> last;
    uint64_t lastOpen = 0;
    const auto keep = [&](std::vector<Trigger> &list) {
      std::vector<Trigger> kept;
      for (Trigger &t : list) {
        const bool tourOwned = t.origin == ExposureRecord::Origin::Visit;
        if (tourOwned && t.openUs >= (sent(t) ? sentCut : cut))
          continue;
        if (tourOwned && t.visitGen == visitGen && (!last || t.openUs >= lastOpen)) {
          last = t.visitIndex;
          lastOpen = t.openUs;
        }
        kept.push_back(std::move(t));
      }
      list = std::move(kept);
    };
    keep(triggerPlan);
    keep(skips);
    return last;
  }

  // Each lane's pending track samples from its splice on, in its planned
  // pieces and, touring, in the visits the tour plans next.
  void bindTracks(const bool (&affected)[2], const uint64_t (&at)[2]) {
    for (int e = 0; e < 2; e++) {
      if (!affected[e])
        continue;
      LaneCtl &l = lanes[e];
      for (const Track &t : l.retracks) {
        const std::optional<uint64_t> from = l.lane->retrack(t, at[e]);
        if (touring && tour)
          tour->retarget(t);
        if (from)
          l.refs.push_back(
              {*from, {Target::tracked(t)}, tracks.count(t.id) ? tracks[t.id].update : 0});
      }
    }
  }

  void restartTour(uint64_t at) {
    const std::optional<size_t> last = dropVisitTriggers(at);
    // The tour restarts behind every window it keeps opening from the
    // splice on; one open across it holds its eyes until it closes.
    const uint64_t splice = at;
    for (const Trigger &t : triggerPlan)
      if (t.origin == ExposureRecord::Origin::Visit && t.openUs >= splice)
        at = std::max(at, t.openUs + t.pulseUs);
    if (last && !visitTable.empty())
      rotation = repeat ? (*last + 1) % visitTable.size() : *last + 1;
    for (int e = 0; e < 2; e++)
      for (const Track &t : lanes[e].retracks)
        lanes[e].lane->retrack(t, at);
    const Fault f = tour->start(rotatedVisits(), repeat, at);
    if (f != Fault::None && visitsRequested) {
      fault("plan", -1, faultName(f), int32_t(f));
      touring = false;
      visitTable.clear();
      for (LaneCtl &l : lanes) {
        l.program = l.applied = {};
        l.lane->hold(at);
      }
    } else {
      planFailed(-1, f);
      if (visitsRequested)
        newTour();
    }
    visitsRequested = false;
  }

  // Whether a plan took so long that its heads would reach the controller
  // after they start: it is planned again from the lanes as they were,
  // with a longer lead, without the controller refusing it.
  bool missedHead(const bool (&affected)[2], const uint64_t (&at)[2]) const {
    const double arrives = now() + leadUs;
    for (int e = 0; e < 2; e++)
      if (affected[e] && lanes[e].snapshot && double(at[e]) < arrives)
        return true;
    return false;
  }

  // A tour whose plans land behind playback at the longest lead, or whose
  // services lag past the deepest reserve through repeated underruns, would
  // only underrun and restart: it stops, named.
  void cannotMeetLead(double costUs) {
    fault("lead", -1, "planning outlasts the lead and reserve", int32_t(costUs));
    endTour(0);
    leadUs = s.options_.leadUs;
    starvedTours = 0;
  }

  void starvedTour(int64_t host) {
    if (!touring || stallUs * STALL_MARGIN < STALL_MAX_US || host - starvedNs < RESTART_FIRST_NS)
      return;
    starvedTours = host - starvedNs < RESTART_CLEAN_NS ? starvedTours + 1 : 1;
    starvedNs = host;
    if (starvedTours >= STARVED_TOURS)
      cannotMeetLead(stallUs);
  }

  // Whether the pending replan only binds track samples into the tour.
  bool binds() const {
    return touring && retrackOnly && !visitsRequested && !lanes[0].recalibrate &&
           !lanes[1].recalibrate;
  }

  void replan() {
    const int64_t prepareStart = hostNow();
    for (int e = 0; e < 2; e++) {
      LaneCtl &l = lanes[e];
      if (l.replan && l.reapply && !touring && l.program.kind == Program::Kind::Scan)
        l.prepared = prepare(e, l.preparedFault);
    }
    warmRecalibrated();
    const double prepareUs = elapsedUs(prepareStart);
    const int64_t stamped = hostNow();
    const double n = s.clock_.toController(stamped);
    const bool recalibrating = lanes[0].recalibrate || lanes[1].recalibrate;
    const bool binding = binds();
    const uint32_t lead =
        leadUs + uint32_t(binding ? std::max(bindCostUs, trialCostUs)
                                  : std::max({recalibrating ? recalibrateCostUs : planCostUs,
                                              trialCostUs, touring ? tourCostUs : 0.0}));
    // A lane resyncing is planned again by its restart; a calibration it
    // takes meanwhile models it from where it stands.
    for (int e = 0; e < 2; e++) {
      LaneCtl &l = lanes[e];
      if (!l.resync || !l.recalibrate)
        continue;
      const Tail tail = l.lane->tail();
      l.lane = std::make_unique<Lane>(config(e));
      l.lane->reset(tail.p, tail.t_us, tail.next_seq);
      l.response.reset();
      l.recalibrate = false;
    }
    bool affected[2] = {!lanes[0].resync && (lanes[0].replan || touring),
                        !lanes[1].resync && (lanes[1].replan || touring)};
    uint64_t at[2] = {0, 0};
    // A queue that would end moving before the splice, or at rest after
    // what is sent now arrives, is drawn on to it first, so the controller
    // never runs past what it holds while the replan lands; the head then
    // follows that packet, a lead later.
    bool drawn = false;
    for (int e = 0; e < 2; e++) {
      LaneCtl &l = lanes[e];
      const uint64_t past = uint64_t(n) + lead + leadUs + l.lane->config().fit.max_us;
      const Tail &tail = l.lane->tail();
      if (affected[e] && !l.resync && tail.t_us < past &&
          (tail.join.moving() || double(tail.t_us) > n + leadUs)) {
        l.lane->extend(past);
        enqueue(e, l.lane->take(), false);
        drawn = true;
      }
    }
    if (drawn)
      flush();
    const uint32_t spliceLead = drawn ? lead + leadUs : lead;
    for (int e = 0; e < 2; e++) {
      if (!affected[e])
        continue;
      LaneCtl &l = lanes[e];
      l.snapshot = std::make_unique<Lane>(*l.lane);
      l.recalibrated = false;
      l.snapshotKey = nextKey;
      if (l.lane->splice(uint64_t(n), spliceLead, at[e]) != Fault::None) {
        markResync(e, "splice behind playback");
        affected[e] = false;
      }
    }
    // A recalibrated lane's head starts with its brake, at its splice.
    const uint64_t heads[2] = {at[0], at[1]};
    bool recalibrated[2] = {false, false};
    for (int e = 0; e < 2; e++)
      if (affected[e] && lanes[e].recalibrate) {
        recalibrate(e, at[e], lead + leadUs + lanes[e].lane->config().fit.max_us);
        rebuildTour();
        at[e] = lanes[e].lane->tail().t_us;
        recalibrated[e] = true;
      }
    bool resumed = false, again[2] = {false, false};
    // A binding keeps the tour's timing: one whose head would arrive late is
    // bound again from the tour as it stood.
    std::unique_ptr<Tour> tourBefore;
    if (touring) {
      if (binding) {
        tourBefore = std::make_unique<Tour>(*tour);
        bindTracks(affected, at);
      } else {
        restartTour(std::max(at[0], at[1]));
      }
    } else {
      const bool resuming = resumable && affected[0] && affected[1];
      resumable = false;
      std::vector<Trigger> plan = resuming ? triggerPlan : std::vector<Trigger>{};
      std::vector<Trigger> skipped = resuming ? skips : std::vector<Trigger>{};
      if (affected[0] || affected[1])
        dropVisitTriggers(affected[0] && affected[1] ? std::min(at[0], at[1])
                                                     : at[affected[0] ? 0 : 1]);
      bool refused = false;
      for (int e = 0; e < 2; e++)
        if (affected[e] && lanes[e].reapply && !apply(e, at[e])) {
          refused = true;
          again[e] = recalibrated[e];
        }
      for (int e = 0; e < 2; e++)
        if (again[e])
          restore(e);
      if (refused && resuming) {
        resumeTour(std::move(plan), std::move(skipped));
        resumed = true;
      } else {
        bindTracks(affected, at);
      }
    }
    // A tour's head holds past the first plans of its visits, which take
    // longer than a head horizon: what follows it is quick to plan.
    extend(n, std::max(at[0], at[1]) + (touring && !binding ? TOUR_HEAD_US : HEAD_HORIZON_US));
    if (missedHead(affected, heads) && (touring || leadUs < MAX_LEAD_US)) {
      for (int e = 0; e < 2; e++)
        if (affected[e] && lanes[e].snapshot) {
          restore(e);
          dropPlanned(e);
          lanes[e].snapshot.reset();
        }
      if (tourBefore)
        tour = std::move(tourBefore);
      else
        rebuildTour();
      if (leadUs >= MAX_LEAD_US)
        return cannotMeetLead(elapsedUs(stamped));
      double &costUs = binding         ? bindCostUs
                       : touring       ? tourCostUs
                       : recalibrating ? recalibrateCostUs
                                       : planCostUs;
      costUs = std::max(elapsedUs(stamped) * 1.5, costUs);
      leadUs = std::min(leadUs * 2, MAX_LEAD_US);
      count(&Metrics::lateRetries);
      for (auto &l : lanes)
        l.replan = l.reapply = true;
      retrackOnly = binding;
      return;
    }
    for (int e = 0; e < 2; e++) {
      LaneCtl &l = lanes[e];
      l.replan = l.reapply = resumed || again[e];
      l.retracks.clear();
      retrackOnly = false;
      l.prepared.reset();
      if (affected[e])
        enqueue(e, l.lane->take(), true);
    }
    flush();
    trialCostUs = 0;
    const double cost = elapsedUs(stamped);
    if (recalibrating)
      recalibrateCostUs = std::max(cost * 1.5, recalibrateCostUs * 0.75);
    else if (binding)
      bindCostUs = std::max(cost * 1.5, bindCostUs * 0.99);
    else
      planCostUs = std::max(cost, planCostUs * 0.75);
    if (touring && !binding)
      tourCostUs = std::max(cost * 1.5, tourCostUs);
    if (touring) {
      // A tour's first plans of its visits follow the head: what the lead
      // must cover runs until the refill passes the head by a horizon.
      headStamp = stamped;
      headEndUs = std::max(at[0], at[1]) + TOUR_HEAD_US + HEAD_HORIZON_US;
    }
    planning.count++;
    planning.lastUs = cost;
    planning.maxUs = std::max(planning.maxUs, cost);
    planningSumUs += cost;
    planning.meanUs = planningSumUs / double(planning.count);
    planning.prepareMaxUs = std::max(planning.prepareMaxUs, prepareUs);
    planning.leadUs = leadUs + planCostUs;
    count(&Metrics::replans);
    refill(n);
    if (binding)
      bindAtNs = prepareStart + int64_t(double(hostNow() - prepareStart) / BIND_SHARE);
  }

  // Fits up to the buffer depth and queues it behind the head, so inputs
  // faster than a top-up never leave a lane on the head horizon alone. Each
  // doubling of the horizon is sent before the next is fitted: a deep
  // refill of dense segments never holds back the motion behind the head.
  void refill(double n) {
    const uint64_t deepest = std::max(fillUs(0), fillUs(1));
    // A tour's first plan of a visit may take longer than a head horizon
    // holds: its refill is sent a head horizon at a time.
    uint64_t ahead = 2 * HEAD_HORIZON_US;
    for (;;) {
      extend(n, {}, ahead);
      for (int e = 0; e < 2; e++)
        if (!lanes[e].resync)
          enqueue(e, lanes[e].lane->take(), false);
      if (headStamp && std::min(lanes[0].lane->tail().t_us, lanes[1].lane->tail().t_us) >= headEndUs) {
        tourCostUs = std::max(elapsedUs(*headStamp), tourCostUs * 0.9);
        headStamp.reset();
      }
      if (ahead >= deepest)
        return;
      flush();
      ahead = touring ? ahead + HEAD_HORIZON_US : 2 * ahead;
    }
  }

  // Whether every lane drawing on is queued `us` ahead.
  bool holding(double us) const {
    const double n = now();
    for (int e = 0; e < 2; e++)
      if (drawsOn(e, n) && double(lanes[e].lane->tail().t_us) < n + us)
        return false;
    return true;
  }

  void extend(double n, std::optional<uint64_t> until = {}, uint64_t ahead = UINT64_MAX) {
    const auto within = [&](uint64_t depth) { return uint64_t(n) + std::min<uint64_t>(depth, ahead); };
    // A lane the planner faulted on goes on with the brake its fault pinned
    // until its retry, so its queue never runs dry while moving.
    if (touring && (lanes[0].faulted || lanes[1].faulted)) {
      for (int e = 0; e < 2; e++)
        if (!lanes[e].resync && !resting(e))
          lanes[e].lane->extend(until.value_or(within(fillUs(e))));
      return;
    }
    if (touring) {
      planFailed(-1, tour->extend(until.value_or(within(std::max(fillUs(0), fillUs(1))))));
      for (const Exposure &x : tour->take())
        planExposure(x);
      return;
    }
    for (int e = 0; e < 2; e++) {
      Lane &lane = *lanes[e].lane;
      if (!drawsOn(e, n))
        continue;
      const Fault f = lane.extend(until.value_or(within(fillUs(e))));
      if (!lanes[e].faulted)
        planFailed(e, f);
    }
  }

  // Reports a planner fault on lane `e` (-1: both, touring) and holds the
  // lane until its retry.
  void planFailed(int e, Fault f) {
    if (f == Fault::None)
      return;
    fault("plan", e, faultName(f), int32_t(f));
    const int64_t host = hostNow();
    for (int k = 0; k < 2; k++)
      if (e < 0 || k == e) {
        LaneCtl &l = lanes[k];
        l.faulted = true;
        l.retryAtNs = host + l.backoffNs;
        l.backoffNs = std::min(l.backoffNs * 2, RETRY_MAX_NS);
      }
  }

  void retryFaulted(int64_t host) {
    for (LaneCtl &l : lanes) {
      if (l.faulted && host >= l.retryAtNs) {
        l.faulted = false;
        l.retriedAtNs = host;
        l.replan = l.reapply = true;
        retrackOnly = false;
      } else if (!l.faulted && l.backoffNs > RETRY_FIRST_NS &&
                 host - l.retriedAtNs > RETRY_CLEAN_NS) {
        l.backoffNs = RETRY_FIRST_NS;
      }
    }
  }

  static void clearFault(LaneCtl &l) {
    l.faulted = false;
    l.backoffNs = RETRY_FIRST_NS;
  }

  // Whether it sent the queues on. Repeating triggers go on with the motion
  // they fire on.
  bool keepFed() {
    if (!started || halting || hostStale)
      return false;
    scheduleRepeats(now());
    syncTriggers();
    if (!topUp())
      return false;
    flush();
    return true;
  }

  // Whether it refilled the queues.
  bool topUp() {
    if (anyHead())
      return false;
    const double n = now();
    bool due = false;
    for (int e = 0; e < 2; e++) {
      LaneCtl &l = lanes[e];
      if (!drawsOn(e, n)) {
        // An active lane left behind the lead starts again from its splice.
        if (!l.resync && active(e) && !l.faulted)
          l.replan = true;
        continue;
      }
      if (double(l.lane->tail().t_us) < n + double(lowWaterUs(e)))
        due = true;
    }
    if (due)
      refill(n);
    return due;
  }

  // What the controller queued from `from` on in place of what was written
  // there and refused.
  void unwrite(int e, uint64_t from) {
    LaneCtl &l = lanes[e];
    auto &w = l.written;
    while (w.size() > 1 && w.back().tUs >= from)
      w.pop_back();
    {
      std::scoped_lock lk(s.ringMtx_);
      for (const SentSegment &g : s.ring_[e])
        if (g.tUs >= from)
          w.push_back(g);
    }
    l.response.rewind(from);
  }

  // `r` in place of what was queued from its start.
  static void write(LaneCtl &l, const Replacement &r) {
    auto &w = l.written;
    if (w.empty() && !r.segments.empty())
      w.push_back({0, r.t_start_us, r.p0, Segment{1, r.p0.x, r.p0.y, r.p0.x, r.p0.y, r.p0.x, r.p0.y}});
    while (w.size() > 1 && w.back().tUs >= r.t_start_us)
      w.pop_back();
    uint64_t t = r.t_start_us;
    Point16 p0 = r.p0;
    for (const Segment &g : r.segments) {
      w.push_back({0, t, p0, g});
      t += g.duration_us;
      p0 = g.p3();
    }
    while (w.size() > 1 && w.front().tUs + WRITTEN_KEEP_US < w.back().tUs)
      w.pop_front();
  }

  void enqueue(int e, Replacement r, bool head) {
    LaneCtl &l = lanes[e];
    std::vector<MirrorSample> mirror;
    if (l.prefix) {
      Prefix prefix = std::move(*l.prefix);
      l.prefix.reset();
      prefix.segments.insert(prefix.segments.end(), r.segments.begin(), r.segments.end());
      r = {prefix.firstSeq, prefix.tStart, prefix.p0, std::move(prefix.segments)};
      mirror = std::move(prefix.mirror);
      head = true;
    }
    if (r.segments.empty()) {
      if (head)
        l.snapshot.reset();
      return;
    }
    const uint64_t lead = mirrorLead(e);
    uint64_t end = r.t_start_us;
    for (const Segment &g : r.segments)
      end += g.duration_us;
    const uint64_t from =
        mirror.empty() ? r.t_start_us + lead : mirror.back().tUs + MIRROR_STEP_US;
    write(l, r);
    for (const MirrorSample &m : reportedMirror(e, from, end + lead, r.t_start_us,
                                                [&](double t) { return writtenAt(e, t); }))
      mirror.push_back(m);
    Point16 q = r.p0;
    for (const Segment &g : r.segments) {
      l.commandPeak.x = std::max(l.commandPeak.x, cubicPeak(q.x, g.p1x, g.p2x, g.p3x));
      l.commandPeak.y = std::max(l.commandPeak.y, cubicPeak(q.y, g.p1y, g.p2y, g.p3y));
      q = g.p3();
    }
    auto sample = mirror.begin();
    uint32_t seq = r.first_seq;
    uint64_t t = r.t_start_us;
    Point16 p0 = r.p0;
    for (size_t i = 0; i < r.segments.size(); i += L::SEGMENTS_PER_PACKET) {
      const size_t last = std::min(r.segments.size(), i + L::SEGMENTS_PER_PACKET);
      if (head && i == 0)
        l.replacement++;
      Outgoing out{seq, t, p0, {r.segments.begin() + i, r.segments.begin() + last},
                   head && i == 0, t + lead, {}, l.replacement};
      if (i == 0 && sample != mirror.end())
        out.mirrorFrom = std::min(out.mirrorFrom, sample->tUs);
      for (const Segment &g : out.segments) {
        t += g.duration_us;
        p0 = g.p3();
      }
      const bool final = last == r.segments.size();
      while (sample != mirror.end() && (final || sample->tUs < t + lead))
        out.mirror.push_back(*sample++);
      seq += uint32_t(out.segments.size());
      l.outbox.push_back(std::move(out));
    }
  }

  void flush() {
    for (int e = 0; e < 2; e++) {
      LaneCtl &l = lanes[e];
      while (!l.outbox.empty() && !l.resync && l.lost.empty()) {
        Outgoing &out = l.outbox.front();
        if (out.head && l.inFlight)
          break;
        // The rest of a replacement follows its head without waiting for
        // the ACK; a refused head takes them down with it.
        if (l.headInFlight && out.replacement != l.headReplacement)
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
    out.sent = ++l.sends;
    uint64_t end = out.tStart;
    for (const Segment &g : out.segments)
      end += g.duration_us;
    l.sentEndUs = end;
    if (out.head) {
      l.headInFlight = true;
      l.headReplacement = out.replacement;
    }
    const int64_t sent = hostNow();
    auto inbox = s.inbox_;
    auto packet = std::make_shared<Outgoing>(std::move(out));
    s.link_->segments(
        head, reinterpret_cast<const Packet::Segment *>(packet->segments.data()),
        [inbox, e, packet, sent, &host = s.host_](Controller::Result<Packet::SegmentsAck> &&r) {
          const int64_t received = host.nowNs();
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
    replied(sent, received);
    if (r.ok() && !out.head && out.replacement == l.retried && out.sent <= l.refusedThrough) {
      // The controller kept a continuation of a refused head, on the queue
      // the head would have replaced, where both agree on their timing.
      s.clock_.add(sent, received, r.ack.now);
      markResync(e, "continuation of a refused head");
      return;
    }
    if (r.ok()) {
      s.clock_.add(sent, received, r.ack.now);
      if (!l.lost.empty())
        replied(l.lostSentNs, received);
      for (const Outgoing &held : l.lost)
        record(e, held);
      if (!l.lost.empty() && l.lost.front().head)
        l.snapshot.reset();
      l.lost.clear();
      l.acked = std::max(l.acked, out.sent);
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
    if (l.resync || out.replacement == l.retried)
      return;
    const Controller::Response &res = r.response;
    const bool follows = !l.lost.empty() && res.failure == Failure::Rejected &&
                         res.status == Status::Gap;
    if (res.failure == Failure::Lost && l.acked > out.sent) {
      // A later packet continuing it was acknowledged first.
      record(e, out, true);
      if (out.head)
        l.snapshot.reset();
      return;
    }
    if (res.failure == Failure::Lost || follows) {
      if (l.lost.empty())
        l.lostSentNs = sent;
      l.lost.push_back(out);
      l.lostSinceNs = received;
      stateWanted = true;
      return;
    }
    if (res.failure != Failure::Rejected) {
      markResync(e, refusal(res));
      return;
    }
    if (out.head && res.status == Status::Late && l.snapshot && leadUs < MAX_LEAD_US) {
      unwrite(e, out.tStart);
      restore(e);
      dropPlanned(e);
      l.snapshot.reset();
      l.outbox.clear();
      l.retried = out.replacement;
      l.refusedThrough = l.sends;
      rebuildTour();
      leadUs = std::min(leadUs * 2, MAX_LEAD_US);
      count(&Metrics::lateRetries);
      for (int k = 0; k < 2; k++)
        if (k == e || touring)
          lanes[k].replan = lanes[k].reapply = true;
      retrackOnly = false;
      return;
    }
    if (++l.refusals > 3)
      l.program = {};
    if (res.status != Status::Late && res.status != Status::Busy &&
        res.status != Status::Disabled && res.status != Status::Gap)
      fault("refused", e, refusal(res), int32_t(res.status), out.firstSeq);
    markResync(e, refusal(res));
    if (touring && out.head && res.status == Status::Late && leadUs >= MAX_LEAD_US)
      cannotMeetLead(planning.lastUs);
  }

  // Adds an acknowledged packet to the sent path: it replaces what was sent
  // from its start on, or with `within` only its own span, for a packet
  // recorded after the ones continuing it.
  void record(int e, const Outgoing &out, bool within = false) {
    std::scoped_lock lk(s.ringMtx_);
    auto &ring = s.ring_[e];
    std::vector<SentSegment> sent;
    uint64_t t = out.tStart;
    Point16 p0 = out.p0;
    uint32_t seq = out.firstSeq;
    for (const Segment &g : out.segments) {
      sent.push_back({seq++, t, p0, g});
      t += g.duration_us;
      p0 = g.p3();
    }
    const uint64_t end = within ? t : UINT64_MAX;
    const auto from = std::lower_bound(ring.begin(), ring.end(), out.tStart,
                                       [](const SentSegment &g, uint64_t at) { return g.tUs < at; });
    const auto to = std::lower_bound(from, ring.end(), end,
                                     [](const SentSegment &g, uint64_t at) { return g.tUs < at; });
    ring.insert(ring.erase(from, to), sent.begin(), sent.end());
    while (!ring.empty() && ring.front().tUs + RING_KEEP_US < ring.back().tUs)
      ring.pop_front();
    auto &mirror = s.mirror_[e];
    const uint64_t mirrorEnd = !within             ? UINT64_MAX
                               : out.mirror.empty() ? out.mirrorFrom
                                                    : out.mirror.back().tUs + 1;
    const auto mFrom = std::lower_bound(mirror.begin(), mirror.end(), out.mirrorFrom,
                                        [](const MirrorSample &m, uint64_t at) { return m.tUs < at; });
    const auto mTo = std::lower_bound(mFrom, mirror.end(), mirrorEnd,
                                      [](const MirrorSample &m, uint64_t at) { return m.tUs < at; });
    mirror.insert(mirror.erase(mFrom, mTo), out.mirror.begin(), out.mirror.end());
    while (!mirror.empty() && mirror.front().tUs + RING_KEEP_US < mirror.back().tUs)
      mirror.pop_front();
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
      const bool streaming = enabled && active(e) && !l.resync && !l.faulted && end > n;
      if (streaming)
        m.minDepthUs = m.minDepthUs < 0 ? m.depthUs : std::min(m.minDepthUs, m.depthUs);
      m.state = !active(e)   ? "idle"
                : !enabled   ? "disabled"
                : l.faulted  ? "faulted"
                : l.resync   ? "restarting"
                : streaming  ? "streaming"
                             : "idle";
      m.playingSeq = l.playing;
      m.tailSeq = l.tail;
      m.free = l.free;
      m.inFlight = l.inFlight;
      m.lagUs = lagOf(e);
      m.program = touring ? "tour" : programName(l.applied.kind);
      m.revision = l.revision;
      m.commandPeakVolts = l.commandPeak / double(Protocol::Limits::D_PER_VOLT);
      m.timing = touring ? std::nullopt : l.timing;
      const Limits &limits = calibration.limits[size_t(profile)][e];
      m.rangeVolts = limits.range_d / double(Protocol::Limits::D_PER_VOLT);
      m.slewVoltsPerMs = limits.slew_d_per_ms / double(Protocol::Limits::D_PER_VOLT);
    }
    if (s.planningProbed_.exchange(false))
      planning.maxUs = planning.prepareMaxUs = planning.trialMaxUs = 0;
    planning.reserveUs = reserveUs();
    planning.replyUs = replyDelayUs(hostNow());
    s.metrics_.planning = planning;
    s.metrics_.streaming =
        s.metrics_.lanes[0].state == "streaming" ||
        s.metrics_.lanes[1].state == "streaming";
    s.metrics_.triggersQueued = uint32_t(triggerQueue.size());
    s.metrics_.repeats = uint32_t(repeats.size());
  }

  // ---- triggers -------------------------------------------------------------

  void planExposure(const Exposure &x) {
    if (x.visit_id >= visitTable.size())
      return;
    const VisitRequest &v = visitTable[x.visit_id];
    if (x.window.close_us <= x.window.open_us)
      return;
    Trigger t;
    t.openUs = x.window.open_us;
    t.pulseUs = uint32_t(x.window.close_us - x.window.open_us);
    t.cameras = x.cameras;
    t.skipped = x.skipped;
    t.origin = ExposureRecord::Origin::Visit;
    t.visitId = v.id;
    t.visitIndex = x.visit_id;
    t.jumpUs = x.jump_us;
    t.jumpBound = x.bound;
    t.strayRad = x.stray_rad;
    t.visitGen = visitGen;
    t.slot = x.visit_id;
    t.program = uint32_t(visitGen);
    stamp(t);
    for (int e = 0; e < 2; e++)
      if (x.eyes & (1 << e)) {
        const VisitRequest::Drawn d = drawnOf(v, e);
        const Reference ref{targetOf(v.aim), d.shape, x.phase_anchor_us};
        if (v.shape.kind == Shape::Kind::Raster)
          t.sweepToleranceD[e] = d.timing.residual.tolerance_d;
        t.reach[e] = d.timing.reach;
        t.hasRef[e] = true;
        t.ref[e] = ref;
        t.update[e] = updateOf(v.aim);
      }
    if (t.skipped) {
      t.key = nextKey++;
      skips.push_back(std::move(t));
      return;
    }
    // One trigger per pulse length, the longest first: open times strictly
    // increase on the controller.
    uint8_t left = x.cameras;
    while (left) {
      uint32_t pulse = 0;
      for (unsigned c = 0; c < CAMERAS; c++)
        if (left & (1u << c))
          pulse = std::max(pulse, x.pulse_us[c]);
      uint8_t group = 0;
      for (unsigned c = 0; c < CAMERAS; c++)
        if ((left & (1u << c)) && x.pulse_us[c] == pulse)
          group |= uint8_t(1u << c);
      left &= uint8_t(~group);
      if (!pulse)
        continue;
      Trigger g = t;
      g.key = nextKey++;
      g.cameras = group;
      g.pulseUs = pulse;
      insertTrigger(std::move(g));
    }
  }

  void reportSkips(double n) {
    for (auto it = skips.begin(); it != skips.end();) {
      if (double(it->openUs) >= n + leadUs) {
        ++it;
        continue;
      }
      Packet::Exposure x{};
      x.cameras = it->cameras;
      x.status = uint8_t(Status::Cancelled);
      publishExposure(*it, x, false);
      it = skips.erase(it);
    }
  }

  // What opened is retired from the queue, but not where the chunk in
  // flight may have replaced it, nor a trigger it carries: that waits for
  // its reply.
  void retire(uint32_t id, Trigger t) {
    t.recorded = recordedEarly.erase(id) > 0;
    fired[id] = std::move(t);
  }

  // Whether `t` is a slot its repeating request may pass over, not started yet.
  bool passOver(const Trigger &t) {
    const auto r = repeats.find(t.requestId);
    if (r == repeats.end() || r->second.sent)
      return false;
    if (r->second.issued)
      r->second.issued--;
    return true;
  }

  void retireTriggers(double n) {
    while (!triggerQueue.empty() && double(triggerQueue.front().openUs) + 500 < n &&
           !(triggerInFlight && queueBase >= inFlightFirst)) {
      retire(queueBase, std::move(triggerQueue.front()));
      triggerQueue.pop_front();
      queueBase++;
    }
    for (auto it = triggerPlan.begin(); it != triggerPlan.end();) {
      const uint64_t key = it->key;
      const bool flying =
          triggerInFlight && std::any_of(inFlight.begin(), inFlight.end(),
                                         [&](const Trigger &f) { return f.key == key; });
      if (double(it->openUs) + 500 < n && !flying) {
        const bool queued = sent(*it) || std::any_of(fired.begin(), fired.end(), [&](const auto &f) {
                              return f.second.key == key;
                            });
        if (!queued && !passOver(*it))
          failLocally(*it, Status::Late);
        it = triggerPlan.erase(it);
      } else {
        ++it;
      }
    }
    for (auto it = fired.begin(); it != fired.end();) {
      const Trigger &t = it->second;
      if (double(t.openUs + t.pulseUs + L::STROBE_MARGIN_US + RECORD_WAIT_US) >= n) {
        ++it;
        continue;
      }
      if (t.recorded) {
        it = fired.erase(it);
        continue;
      }
      WARN("Motion trigger %u: no record from the controller", unsigned(it->first));
      Packet::Exposure x{};
      x.id = it->first;
      x.cameras = t.cameras;
      x.status = uint8_t(Status::Timeout);
      publishExposure(t, x, false, true);
      it = fired.erase(it);
    }
    recordedEarly.erase(recordedEarly.begin(), recordedEarly.lower_bound(queueBase));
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
    // A frozen trigger the plan withdrew fires all the same: one planned
    // inside it or its readout, or inside one that fired, on a shared
    // camera comes too late.
    const auto inside = [&](const Trigger &t, const Trigger &q, uint64_t slack) {
      const uint8_t shared = q.cameras & t.cameras;
      return shared && t.openUs + slack < q.openUs + q.pulseUs + readoutOf(shared);
    };
    const auto blocked = [&](const Trigger &t) {
      for (size_t i = 0; i < frozen; i++)
        if (inside(t, triggerQueue[i], 0) &&
            std::none_of(triggerPlan.begin(), triggerPlan.end(),
                         [&](const Trigger &p) { return p.key == triggerQueue[i].key; }))
          return true;
      return std::any_of(fired.begin(), fired.end(),
                         [&](const auto &f) { return inside(t, f.second, OPEN_NUDGE_US); });
    };
    std::vector<uint64_t> late, passed;
    for (const Trigger &t : triggerPlan) {
      if (std::any_of(triggerQueue.begin(), triggerQueue.begin() + long(frozen),
                      [&](const Trigger &q) { return q.key == t.key; }) ||
          std::any_of(fired.begin(), fired.end(),
                      [&](const auto &f) { return f.second.key == t.key; }))
        continue;
      if ((frozen && t.openUs <= floor) || blocked(t)) {
        if (passOver(t))
          passed.push_back(t.key);
        else
          late.push_back(t.key);
      }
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
    } else if (i < triggerQueue.size()) {
      sendTriggers(queueBase + uint32_t(i), {}, {});
    }
    for (uint64_t key : late)
      for (auto it = triggerPlan.begin(); it != triggerPlan.end(); ++it)
        if (it->key == key) {
          failLocally(*it, Status::Late);
          triggerPlan.erase(it);
          break;
        }
    std::erase_if(triggerPlan, [&](const Trigger &t) {
      return std::find(passed.begin(), passed.end(), t.key) != passed.end();
    });
  }

  void sendTriggers(uint32_t firstId, std::vector<Trigger> chunk,
                    std::vector<Packet::Trigger> items, bool resent = false) {
    Packet::TriggersHeader head{};
    head.count = uint8_t(items.size());
    head.first_id = firstId;
    for (const Trigger &t : chunk)
      if (const auto r = repeats.find(t.requestId); r != repeats.end())
        r->second.sent = true;
    triggerInFlight = true;
    inFlightFirst = firstId;
    inFlight = chunk;
    const int64_t sent = hostNow();
    auto inbox = s.inbox_;
    auto payload = std::make_shared<std::vector<Packet::Trigger>>(std::move(items));
    auto entries = std::make_shared<std::vector<Trigger>>(std::move(chunk));
    s.link_->triggers(head, payload->data(),
                      [inbox, payload, entries, firstId, sent, resent, &host = s.host_](
                          Controller::Result<Packet::TriggersAck> &&r) {
                        const int64_t received = host.nowNs();
                        inbox->post([r = std::move(r), payload, entries, firstId, sent, resent,
                                     received](Planner &p) {
                          p.onTriggers(firstId, *entries, *payload, r, sent, received, resent);
                        });
                      });
    count(&Metrics::triggerPackets);
  }

  // A lost reply leaves the chunk perhaps queued: it counts as queued and
  // goes again under the same IDs, which replaces it, once and only while
  // it opens past the freeze; otherwise the triggers behind it go on at
  // once, and a chunk the controller never took shows as a Gap there. A
  // resent chunk the controller refuses as already fired was queued the
  // first time.
  void onTriggers(uint32_t firstId, const std::vector<Trigger> &chunk,
                  const std::vector<Packet::Trigger> &items,
                  const Controller::Result<Packet::TriggersAck> &r, int64_t sent,
                  int64_t received, bool resent) {
    triggerInFlight = false;
    if (!r.ok() && r.response.failure == Failure::Lost && !halting) {
      if (firstId >= queueBase) {
        triggerQueue.resize(std::min<size_t>(triggerQueue.size(), firstId - queueBase));
        triggerQueue.insert(triggerQueue.end(), chunk.begin(), chunk.end());
      }
      const bool ahead = chunk.empty() || double(chunk.front().openUs) >=
                                              now() + leadUs + TRIGGER_FREEZE_US;
      if (!resent && ahead)
        sendTriggers(firstId, chunk, items, true);
      return;
    }
    if (resent && !r.ok() && r.response.failure == Failure::Rejected &&
        r.response.status == Status::Late)
      return;
    if (r.ok()) {
      s.clock_.add(sent, received, r.ack.now);
      if (chunk.empty() && triggerResync) {
        // Everything from the controller's next trigger on is gone: what
        // fired before it is reported later, the rest is sent again.
        triggerResync = false;
        for (size_t i = 0; i < triggerQueue.size(); i++)
          if (queueBase + uint32_t(i) < r.ack.tail_id)
            retire(queueBase + uint32_t(i), triggerQueue[i]);
        triggerQueue.clear();
        queueBase = r.ack.tail_id;
        return;
      }
      if (firstId < queueBase)
        return;
      if (chunk.empty()) {
        // Triggers that fired before the truncation arrived stay queued.
        const uint32_t tail = std::max(firstId, r.ack.tail_id);
        triggerQueue.resize(std::min<size_t>(triggerQueue.size(), tail - queueBase));
        return;
      }
      triggerQueue.resize(std::min<size_t>(triggerQueue.size(), firstId - queueBase));
      triggerQueue.insert(triggerQueue.end(), chunk.begin(), chunk.end());
      if (r.ack.tail_id >= triggerQueue.size())
        queueBase = r.ack.tail_id - uint32_t(triggerQueue.size());
      return;
    }
    const Status status =
        r.response.failure == Failure::Rejected ? r.response.status : Status::Cancelled;
    // A chunk refused as already fired left the controller's queue as it
    // was: its triggers stay planned, sent again by the next sync while
    // still past the freeze.
    if (status != Status::Late)
      for (const Trigger &t : chunk)
        for (auto it = triggerPlan.begin(); it != triggerPlan.end(); ++it)
          if (it->key == t.key) {
            failLocally(*it, status);
            triggerPlan.erase(it);
            break;
          }
    if (status == Status::Late && firstId >= queueBase)
      refusedLate(refusal(r.response), firstId);
    else if (status == Status::Gap)
      fault("triggers", -1, refusal(r.response), int32_t(status), firstId);
    // The controller's queue ends before what this planner holds of it (a
    // lost chunk counted as queued): truncating it all from ID 0 gives its
    // next trigger.
    if (status == Status::Gap && !halting) {
      triggerResync = true;
      sendTriggers(0, {}, {});
    }
  }

  // Late refusals of one trigger replacement, reported with how many chunks
  // the controller refused once it is replaced, or LATE_REPORT_NS on.
  struct LateRefusals {
    uint64_t replacement = 0;
    uint16_t count = 0;
    uint32_t firstId = 0;
    std::string detail;
    int64_t sinceNs = 0;
  } late;
  uint64_t triggerReplacements = 0;

  void refusedLate(const std::string &detail, uint32_t firstId) {
    if (late.count && late.replacement != triggerReplacements)
      reportLate();
    if (!late.count)
      late = {triggerReplacements, 0, firstId, detail, hostNow()};
    late.count = uint16_t(std::min<uint32_t>(late.count + 1u, UINT16_MAX));
  }

  void reportLate() {
    if (!late.count)
      return;
    FaultRecord rec;
    rec.kind = "triggers";
    rec.detail = late.detail;
    rec.value = int32_t(Status::Late);
    rec.seq = late.firstId;
    rec.count = late.count;
    rec.atNs = hostNow();
    rec.atUs = s.clock_.valid() ? uint64_t(std::max(0.0, now())) : 0;
    publish(rec);
    late.count = 0;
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
      if (t.recorded)
        return;
    } else if (x.id >= queueBase && x.id - queueBase < triggerQueue.size()) {
      t = triggerQueue[x.id - queueBase];
      recordedEarly.insert(x.id);
    } else if (triggerInFlight && x.id >= inFlightFirst && x.id - inFlightFirst < inFlight.size()) {
      // It fired before the reply that queues it came back.
      t = inFlight[x.id - inFlightFirst];
      recordedEarly.insert(x.id);
    } else {
      return;
    }
    publishExposure(t, x, true);
  }

  void publishExposure(const Trigger &t, const Packet::Exposure &x, bool reported,
                       bool unrecorded = false) {
    ExposureRecord rec;
    rec.id = reported || unrecorded ? x.id : 0;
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
    rec.jumpUs = t.jumpUs;
    rec.jumpBound = t.jumpBound;
    rec.strayRad = t.strayRad;
    rec.requestId = t.requestId;
    rec.occurrence = t.occurrence;
    rec.slot = t.slot;
    rec.program = t.program;
    rec.skipped = t.skipped;
    rec.unpaced = t.unpaced && rec.status == Status::Timeout && !unrecorded;
    rec.unrecorded = unrecorded;
    if (t.skipped)
      rec.reason = "deadline";
    else if (rec.unpaced)
      rec.reason = "readout";
    else if (unrecorded)
      rec.reason = "no record from the controller";
    rec.calibrationId = t.calibrationId;
    rec.profile = t.profile;
    const uint8_t eyes = eyesOf(t.cameras);
    for (int e = 0; e < 2; e++) {
      if (!(eyes & (1 << e)))
        continue;
      const Packet::EyeStrobe &strobe = x.eyes[e];
      EyeExposure &eye = rec.eyes[e];
      eye.present = true;
      eye.pulseUs = t.pulseUs;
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
      eye.lagUs = t.lag[e];
      eye.sweepToleranceD = t.sweepToleranceD[e];
      eye.reach = t.reach[e];
      const uint64_t cover = uint64_t(std::ceil(std::max(0.0, peak(t.lag[e]))));
      const uint64_t from = open - std::min(open, cover);
      {
        std::scoped_lock lk(s.ringMtx_);
        for (const SentSegment &g : s.ring_[e])
          if (g.tUs + g.segment.duration_us > from && g.tUs <= close)
            eye.segments.push_back(g);
        for (const MirrorSample &m : s.mirror_[e])
          if (m.tUs + MIRROR_STEP_US > open && m.tUs < close + MIRROR_STEP_US)
            eye.mirror.push_back(m);
      }
      const double mid = (double(open) + double(close)) / 2 - t.commandLeadUs;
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
      // A track's centre is bound late: a visit is drawn on the last sample
      // the lane took up before its window opened.
      const double bound = t.hasRef[e] ? double(open) - t.commandLeadUs : mid;
      if (ref && ref->target.kind == Target::Kind::Track)
        for (const RefEntry &r : lanes[e].refs)
          if (double(r.fromUs) <= bound && r.ref.target.kind == Target::Kind::Track &&
              r.ref.target.track.id == ref->target.track.id &&
              r.ref.target.track.t_ref_us >= ref->target.track.t_ref_us) {
            ref->target.track = r.ref.target.track;
            update = r.update;
          }
      if (update)
        eye.trackUpdates.push_back(update);
      if (ref) {
        const Lane &lane = *lanes[e].lane;
        eye.intended = true;
        eye.intendedVolts = dToVolts(lane.reference(*ref, mid));
        eye.intendedAngle = lane.config().model.angle(eye.intendedVolts);
        eye.centerAngle = lane.config().model.angle(dToVolts(lane.reference({ref->target}, mid)));
        if (ref->target.kind == Target::Kind::Track) {
          eye.tracked = true;
          eye.trackDirection = ref->target.track.at(mid);
          eye.trackAgeUs = mid - double(ref->target.track.t_ref_us);
          if (const auto it = shiftedFrom.find(update); it != shiftedFrom.end()) {
            eye.trackShifted = true;
            eye.trackShift = it->second.at(mid) - eye.trackDirection;
          }
        }
        // Only a lane that inverts its plant puts the mirror on the path; an
        // uncompensated one's shortfall is in its mirror samples.
        if (rec.status == Status::Ok && reported && lane.modelled())
          for (const MirrorSample &m : eye.mirror)
            if (m.tUs >= open && m.tUs <= close) {
              // A visit is held to the path it was asked to draw, a scan
              // edited live to the plan blending between its edits.
              const Vec2 planned = std::isfinite(m.planned.x) && !t.through && !t.hasRef[e]
                                       ? m.planned
                                       : lane.reference(*ref, double(m.tUs) - t.commandLeadUs);
              const auto angle = [&](Vec2 d) { return lane.config().model.angle(d / D_PER_VOLT); };
              eye.residualD = std::max(eye.residualD, peak(m.d - planned));
              eye.residualRad = std::max(eye.residualRad, peak(angle(m.d) - angle(planned)));
            }
      }
      if (rec.status == Status::Ok && reported && strobe.strobe_rise && strobe.strobe_fall &&
          x.t_trigger && rec.strobe == ExposureRecord::Strobe::Ok) {
        if (double(strobe.strobe_rise) > double(x.t_trigger) + STROBE_TOLERANCE_US)
          rec.strobe = ExposureRecord::Strobe::Late;
        else if (double(strobe.strobe_fall - strobe.strobe_rise) + STROBE_TOLERANCE_US <
                 double(eye.pulseUs ? eye.pulseUs : t.pulseUs))
          rec.strobe = ExposureRecord::Strobe::Short;
        if (rec.strobe != ExposureRecord::Strobe::Ok)
          rec.reason = "strobe " + std::to_string(int64_t(strobe.strobe_rise) - int64_t(x.t_trigger)) +
                       " us after the trigger, open " +
                       std::to_string(int64_t(strobe.strobe_fall) - int64_t(strobe.strobe_rise)) +
                       " of " + std::to_string(t.pulseUs) + " us";
      }
    }
    if (x.clamped & t.cameras) {
      rec.offPath = true;
      rec.reason = "guard";
    }
    if (rec.status == Status::Ok && reported && !rec.offPath)
      for (int e = 0; e < 2; e++)
        if ((eyes & (1 << e)) && offPlanAt(e, rec.eyes[e], t)) {
          rec.offPath = true;
          rec.reason = "lane off its plan inside the window";
        }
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
    if (reported && x.t_trigger)
      publishEvents(rec);
  }

  void publishEvents(const ExposureRecord &rec) {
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
      if (eye >= 0)
        s.recordWindow(eye, {e->openNs, e->closeNs});
      s.exposureOut_[c]->push(std::move(e));
    }
  }

  // ---- faults, host gate, metrics -------------------------------------------

  void fault(const std::string &kind, int lane, const std::string &detail,
             int32_t value = 0, uint32_t seq = 0, int32_t index = -1,
             std::optional<uint64_t> kept = std::nullopt) {
    FaultRecord rec;
    rec.index = index;
    rec.kept = kept;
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

  void count(uint64_t Metrics::*field) { metricsAdd(field, 1); }

  void metricsAdd(uint64_t Metrics::*field, uint64_t n) {
    std::scoped_lock lk(s.metricsMtx_);
    s.metrics_.*field += n;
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
    const int64_t patience = s.searching_ ? int64_t(L::LEASE_US) * 1000 : HOST_STALE_NS;
    const bool stale = host - s.hostAliveNs_.load() > patience;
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

// What a link's sink reaches the stream through; close() severs it, so a
// link never holds the stream.
struct Stream::Inlet {
  std::mutex mtx;
  Stream *stream;
};

static Controller::Link::Ptr opened(Controller::Link::Ptr link) {
  if (!link)
    throw std::invalid_argument("Motion needs an open controller link");
  return link;
}

Stream::Stream(Controller::Link::Ptr link, Options options)
    : link_(opened(std::move(link))), host_(link_->clock()), options_(options),
      inbox_(std::make_shared<Inbox>()), hostAliveNs_(hostNow()), inlet_(std::make_shared<Inlet>()) {
  inlet_->stream = this;
  planner_ = std::make_unique<Planner>(*this);
  meter_ = std::make_unique<Meter::ThreadMeter>(
      "motion", std::vector<std::string>{"input", "link"},
      std::vector<std::string>{"segments", "triggers"}, hostNow() / 1'000'000);
  auto inbox = inbox_;
  exposureSub_ = link_->onExposure([inbox](const Packet::Exposure &x) {
    inbox->post([x](Planner &p) { p.onExposure(x); });
  });
  faultSub_ = link_->onFault([inbox, &host = host_](const Packet::Fault &f) {
    const int64_t received = host.nowNs();
    inbox->post([f, received](Planner &p) { p.onFault(f, received); });
  });
  stateSub_ = link_->onState([inbox, &host = host_](const Packet::State &st) {
    const int64_t received = host.nowNs();
    inbox->post([st, received](Planner &p) { p.onState(st, received, received, true); });
  });
  closedSub_ = link_->onClosed([inbox](const std::string &reason) {
    inbox->post([reason](Planner &p) {
      p.fault("closed", -1, reason);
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
  planner_->paced(hostNow());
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
  post([profile, at](Planner &p) {
    p.grantedNs = at;
    p.setProfile(profile);
  });
}

uint64_t Stream::setTrack(uint32_t id, const TrackInput &track) {
  return submitTrack(id, track, Source::Call);
}

uint64_t Stream::submitTrack(uint32_t id, const TrackInput &track, Source source) {
  const uint64_t update = nextTrackUpdate_++;
  {
    std::scoped_lock lk(configMtx_);
    tracks_[id] = track;
  }
  post([id, track, update](Planner &p) { p.setTrack(id, track, update); }, source,
       uint64_t(id) + 1);
  return update;
}

void Stream::dropTrack(uint32_t id) {
  {
    std::scoped_lock lk(configMtx_);
    tracks_.erase(id);
  }
  post([id](Planner &p) { p.tracks.erase(id); });
}

Target Stream::resolve(const Aim &aim) const {
  if (aim.track) {
    std::scoped_lock lk(configMtx_);
    if (const auto it = tracks_.find(*aim.track); it != tracks_.end())
      return Target::tracked(trackFrom(*aim.track, it->second, clock_));
    return unsampled(*aim.track);
  }
  return aim.target;
}

Fault scanTiming(const Lane &lane, const Reference &ref, const Shape &asked, uint32_t leadUs,
                 bool fastest, SweepRule rule, ScanTiming &t) {
  const Shape &shape = ref.shape;
  t = {};
  t.periodUs = shape.period();
  t.fastest = fastest;
  t.reach = asked.size() > 0 ? shape.size() / asked.size() : 1;
  if (shape.kind == Shape::Kind::Raster) {
    const Raster &r = shape.raster;
    t.rows = r.rows;
    t.rowUs = r.row_us;
    t.turnUs = r.rows > 1 ? r.blank_us : 0;
    t.backUs = r.blank_us + r.flyback_us;
  }
  if (const Fault f = lane.sweeps(ref, t.sweeps, leadUs, rule.toleranceD, rule.leastUs, &t.residual);
      f != Fault::None)
    return f;
  double valid = 0;
  for (const Shape::Sweep &w : t.sweeps)
    valid += w.length_us;
  t.validFraction = t.periodUs ? valid / t.periodUs : 0;
  return Fault::None;
}

// The memo key of a scan request; none for a tracked target, whose path
// moves with the track.
// What is drawn at a track holds while the track stays about there.
constexpr double TRACK_CELL_RAD = 0.01;

std::vector<double> scanKey(int e, uint64_t generation, Profile profile,
                                           const Reference &ref, std::optional<uint32_t> period,
                                           SweepRule rule, double quality, bool scanTurns) {
  const Target &t = ref.target;
  std::vector<double> k{double(e), double(generation), double(profile), period ? double(*period) : -1,
                        rule.toleranceD, double(rule.leastUs), quality, double(scanTurns), double(t.kind)};
  if (t.kind == Target::Kind::Track)
    k.insert(k.end(), {std::round(t.track.direction.x / TRACK_CELL_RAD),
                       std::round(t.track.direction.y / TRACK_CELL_RAD), t.track.distance_mm});
  else if (t.kind != Target::Kind::Volts && t.kind != Target::Kind::Code)
    k.insert(k.end(), {t.value.x, t.value.y, t.distance_mm});
  ref.shape.appendKey(k);
  return k;
}

// What the turns of a still raster belong to, whatever its centre, size and
// axis.
std::optional<std::vector<double>> turnsKey(int e, uint64_t generation, Profile profile,
                                            const Reference &ref, std::optional<uint32_t> period) {
  if (!period || !*period || ref.shape.kind != Shape::Kind::Raster || ref.target.kind == Target::Kind::Track)
    return std::nullopt;
  const Raster &r = ref.shape.raster;
  return std::vector<double>{double(e), double(generation), double(profile), double(*period),
                             double(r.rows), double(r.bidirectional)};
}

// Memo entries kept before the memo starts over.
constexpr size_t SCAN_MEMOS = 256;

Refusal Stream::check(int e, Reference ref, std::optional<uint32_t> fastest,
                      std::optional<Program::Prepared> &prepared, double quality,
                      bool scanTurns, bool keepTurns) const {
  CalibrationInput calibration;
  Profile profile;
  {
    std::scoped_lock lk(configMtx_);
    calibration = calibration_;
    profile = profile_;
  }
  Lane lane(laneConfig(calibration, profile, e, quality, scanTurns));
  const int64_t host = hostNow();
  const uint64_t t0 = clock_.valid() ? uint64_t(std::max(0.0, clock_.toController(host))) : 0;
  // From where the lane is commanded now, through the transfer and a period.
  Point16 from{};
  if (const std::optional<PoseAt> pose = poseAt(host); pose && pose->eyes[e].valid)
    from = {int16_t(std::lround(pose->eyes[e].d.x)), int16_t(std::lround(pose->eyes[e].d.y))};
  lane.reset(from, t0, 0);
  // What the lane draws of `ref`, found once per key.
  const auto closest = [&] {
    const auto key = scanKey(e, calibration.generation, profile, ref, fastest, {}, quality, scanTurns);
    {
      std::scoped_lock lk(scansMtx_);
      if (const auto it = scans_.find(key); it != scans_.end() && (it->second.shape || it->second.fault != Fault::None)) {
        Reference found = ref;
        if (it->second.shape)
          found.shape = *it->second.shape;
        if (ref.target.kind != Target::Kind::Track ||
            (it->second.shape && lane.drawable(found) == Fault::None)) {
          ref.shape = found.shape;
          return it->second.fault;
        }
      }
    }
    const auto turns = turnsKey(e, calibration.generation, profile, ref, fastest);
    if (turns && keepTurns) {
      std::optional<Shape> found;
      {
        std::scoped_lock lk(scansMtx_);
        if (const auto it = turns_.find(*turns); it != turns_.end())
          found = it->second;
      }
      if (found) {
        Reference kept = ref;
        kept.shape = *found;
        kept.shape.raster.amp_x_rad = ref.shape.raster.amp_x_rad;
        kept.shape.raster.amp_y_rad = ref.shape.raster.amp_y_rad;
        kept.shape.raster.axis_rad = ref.shape.raster.axis_rad;
        if (lane.drawable(kept) == Fault::None) {
          ref.shape = kept.shape;
          return Fault::None;
        }
      }
    }
    const Fault f = lane.closest(ref, fastest);
    if (turns && f == Fault::None) {
      std::scoped_lock lk(scansMtx_);
      turns_.insert_or_assign(*turns, ref.shape);
    }
    std::scoped_lock lk(scansMtx_);
    if (scans_.size() >= SCAN_MEMOS)
      scans_.clear();
    ScanMemo &memo = scans_[key];
    memo.fault = f;
    if (f == Fault::None)
      memo.shape = ref.shape;
    return f;
  };
  if (ref.shape.invalid())
    return {Fault::Shape, e};
  if (const Fault f = closest(); f != Fault::None)
    return {f, e};
  prepared = Program::Prepared{calibration.generation, profile, ref.shape};
  const int64_t drawStart = hostNow();
  if (const Fault f = lane.follow(ref, t0); f != Fault::None)
    return {f, e};
  const uint64_t landed = std::max<uint64_t>(lane.landing(double(t0) + 1), t0);
  if (const Fault f = lane.extend(landed + std::min<uint64_t>(ref.shape.period(), CHECK_SPAN_US) +
                                  HEAD_HORIZON_US);
      f != Fault::None)
    return {f, e};
  prepared->drawUs = double(hostNow() - drawStart) / 1000.0;
  return {};
}

Fault Stream::timed(int e, const Reference &ref, const Shape &asked, bool fastest, SweepRule rule,
                    double quality, bool scanTurns, Program::Timed &out) const {
  CalibrationInput calibration;
  Profile profile;
  {
    std::scoped_lock lk(configMtx_);
    calibration = calibration_;
    profile = profile_;
  }
  auto key = scanKey(e, calibration.generation, profile, ref, std::nullopt, rule, quality, scanTurns);
  key.push_back(asked.size());
  {
    std::scoped_lock lk(scansMtx_);
    if (const auto it = scans_.find(key); it != scans_.end() && it->second.timing) {
      out = {calibration.generation, profile, *it->second.timing};
      out.timing.fastest = fastest;
      return Fault::None;
    }
  }
  const Lane lane(laneConfig(calibration, profile, e, quality, scanTurns));
  out = {calibration.generation, profile, {}};
  if (const Fault f = scanTiming(lane, ref, asked, leadOf(calibration, profile), fastest, rule,
                                 out.timing);
      f != Fault::None)
    return f;
  std::scoped_lock lk(scansMtx_);
  if (scans_.size() >= SCAN_MEMOS)
    scans_.clear();
  scans_[key].timing = out.timing;
  return Fault::None;
}

Fault Stream::reach(int e, const Target &target) const {
  CalibrationInput calibration;
  Profile profile;
  {
    std::scoped_lock lk(configMtx_);
    calibration = calibration_;
    profile = profile_;
  }
  return Lane(laneConfig(calibration, profile, e)).leavesRange({target}) ? Fault::Range
                                                                         : Fault::None;
}

Refusal Stream::follow(uint8_t eyes, const Aim (&aim)[2]) {
  for (int e = 0; e < 2; e++)
    if (eyes & (1 << e))
      if (const Fault f = reach(e, resolve(aim[e])); f != Fault::None)
        return {f, e};
  submitFollow(eyes, aim, Source::Call);
  return {};
}

void Stream::submitFollow(uint8_t eyes, const Aim (&aim)[2], Source source) {
  std::array<Program, 2> programs;
  for (int e = 0; e < 2; e++) {
    programs[e].kind = Program::Kind::Follow;
    programs[e].aim = aim[e];
  }
  post(
      [eyes, programs](Planner &p) {
        const Program both[2] = {programs[0], programs[1]};
        p.setPrograms(eyes, both);
      },
      source);
}

// While a call finds what the lanes draw, the host is busy, not unresponsive,
// for up to a controller lease.
struct Stream::Searching {
  Stream &stream;
  explicit Searching(Stream &s) : stream(s) {
    stream.hostAlive();
    stream.searching_++;
  }
  ~Searching() {
    stream.hostAlive();
    stream.searching_--;
  }
};

Refusal Stream::prepareScan(uint8_t eyes, Program (&programs)[2]) const {
  for (int e = 0; e < 2; e++) {
    Program &p = programs[e];
    if (!(eyes & (1 << e)) || p.kind != Program::Kind::Scan)
      continue;
    const Reference ref{resolve(p.aim), p.shape, anchorFrom(p.phaseAnchorNs, clock_)};
    if (const Refusal r = check(e, ref, p.fastestPeriodUs, p.prepared, 1, true, p.keepTurns);
        r.fault != Fault::None)
      return r;
    Program::Timed t;
    if (const Fault f =
            timed(e, {ref.target, p.prepared->shape, ref.phase_anchor_us}, p.shape,
                  p.fastestPeriodUs.has_value(), {p.sweepToleranceD}, 1, true, t);
        f != Fault::None)
      return {f, e};
    p.timed = t;
  }
  return {};
}

Refusal Stream::scan(uint8_t eyes, Program (&programs)[2]) {
  const Searching searching(*this);
  if (const Refusal r = prepareScan(eyes, programs); r.fault != Fault::None)
    return r;
  std::array<Program, 2> copy{programs[0], programs[1]};
  post([eyes, copy](Planner &p) {
    const Program both[2] = {copy[0], copy[1]};
    p.setPrograms(eyes, both);
  });
  return {};
}

Refusal Stream::prepareVisits(std::vector<VisitRequest> &list, double quality) const {
  for (size_t i = 0; i < list.size(); i++)
    for (int e = 0; e < 2; e++) {
      VisitRequest &v = list[i];
      if (!(v.eyes & (1 << e)))
        continue;
      const Reference ref{resolve(v.aim), v.shape, anchorFrom(v.phaseAnchorNs, clock_)};
      if (v.shape.kind == Shape::Kind::None) {
        if (const Fault f = reach(e, ref.target); f != Fault::None)
          return {f, e, int32_t(i)};
        continue;
      }
      std::optional<Program::Prepared> prepared;
      if (Refusal r = check(e, ref, v.turns(), prepared, quality, false); r.fault != Fault::None) {
        r.index = int32_t(i);
        return r;
      }
      Program::Timed t;
      if (const Fault f = timed(e, {ref.target, prepared->shape, ref.phase_anchor_us}, v.shape,
                                v.fastest, v.sweepRule(), quality, false, t);
          f != Fault::None)
        return {f, e, int32_t(i)};
      v.drawn[e] = VisitRequest::Drawn{t.generation, t.profile, prepared->shape, t.timing};
    }
  return {};
}

Refusal Stream::visits(std::vector<VisitRequest> list, bool repeat, Jumps jumps) {
  const Searching searching(*this);
  jumps.quality = std::clamp(jumps.quality, 0.0, 1.0);
  if (const Refusal r = prepareVisits(list, jumps.quality); r.fault != Fault::None)
    return r;
  post([list = std::move(list), repeat, jumps](Planner &p) mutable {
    p.setVisits(std::move(list), repeat, jumps);
  });
  return {};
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
  post([eyes](Planner &p) {
    if (eyes == (LEFT | RIGHT))
      p.halt();
    else
      for (int e = 0; e < 2; e++)
        if (eyes & (1 << e))
          p.haltLane(e);
  });
}

void Stream::hold(uint8_t eyes) {
  post([eyes](Planner &p) { p.hold(eyes); });
}

void Stream::setReadout(const PerCamera &readoutUs) {
  post([readoutUs](Planner &p) { p.setReadout(readoutUs); });
}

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
  auto in = PortPipe::makeInPort<P>("motion", port, tag, [inlet, deliver](const P &item) {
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
  const std::string port = eyes == (LEFT | RIGHT) ? "setpoint/both"
                           : eyes == LEFT         ? "setpoint/L"
                                                  : "setpoint/R";
  return link<Setpoint::Ptr>(source, SETPOINT_TAG, port,
                             [eyes, last](Stream &s, const Setpoint::Ptr &p) {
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
                               s.submitFollow(eyes, aim, Source::Link);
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
      "motion", std::string("exposures/") + "CLR"[c], EXPOSURE_TAG, queue, queue.get());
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
    const auto [hostNs, exposed] = s->exposureMidpoint(e, frame);
    const auto pose = s->poseAt(hostNs);
    if (!pose || !pose->eyes[e].mirrorValid)
      return std::nullopt;
    PoseSample out;
    out.hostNs = hostNs;
    out.exposed = exposed;
    out.controllerUs = pose->controllerUs;
    out.volts = dToVolts(pose->eyes[e].mirror);
    std::scoped_lock ck(s->configMtx_);
    out.steering = s->calibration_.steering[e];
    return out;
  });
  return adopt([&]() -> LinkPtr {
    (*std::static_pointer_cast<std::function<void(const PoseView::Ptr &)>>(sink.sink))(view);
    return std::make_shared<PoseLink>(view, "motion", sink.nodeId, std::string("pose/") + "LR"[e]);
  });
}

namespace {

// Catmull-Rom through the samples around `t`; the last sample holds.
void interpolate(const std::deque<MirrorSample> &samples, double t, EyePose &pose) {
  if (samples.empty() || t < double(samples.front().tUs))
    return;
  pose.mirrorValid = true;
  if (t >= double(samples.back().tUs)) {
    pose.mirror = samples.back().d;
    return;
  }
  const auto next = std::upper_bound(
      samples.begin(), samples.end(), t,
      [](double v, const MirrorSample &m) { return v < double(m.tUs); });
  const size_t i = size_t(next - samples.begin()) - 1, n = samples.size();
  const auto adjacent = [&](size_t a) {
    return samples[a + 1].tUs - samples[a].tUs == MIRROR_STEP_US;
  };
  if (!adjacent(i)) {
    pose.mirror = samples[i].d;
    return;
  }
  const Vec2 p1 = samples[i].d, p2 = samples[i + 1].d;
  const Vec2 p0 = i > 0 && adjacent(i - 1) ? samples[i - 1].d : p1;
  const Vec2 p3 = i + 2 < n && adjacent(i + 1) ? samples[i + 2].d : p2;
  const double h = MIRROR_STEP_US, u = (t - double(samples[i].tUs)) / h;
  const Vec2 m1 = (p2 - p0) * 0.5, m2 = (p3 - p1) * 0.5;
  const double u2 = u * u, u3 = u2 * u;
  pose.mirror = p1 * (2 * u3 - 3 * u2 + 1) + m1 * (u3 - 2 * u2 + u) + p2 * (-2 * u3 + 3 * u2) +
                m2 * (u3 - u2);
  pose.mirrorRate = (p1 * (6 * u2 - 6 * u) + m1 * (3 * u2 - 4 * u + 1) + p2 * (-6 * u2 + 6 * u) +
                     m2 * (3 * u2 - 2 * u)) /
                    h;
}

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
  for (int e = 0; e < 2; e++) {
    EyePose &pose = out.eyes[e];
    interpolate(mirror_[e], t, pose);
    if (models[e].raw)
      continue;
    if (pose.valid)
      pose.angles = models[e].angle(dToVolts(pose.d));
    if (pose.mirrorValid)
      pose.mirrorAngles = models[e].angle(dToVolts(pose.mirror));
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
