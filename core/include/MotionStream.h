// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once
#include <cmath>

#include <array>
#include <atomic>
#include <condition_variable>
#include <cstdint>
#include <deque>
#include <functional>
#include <future>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <thread>
#include <vector>

#include <Motion/Response.h>
#include <Motion/Tour.h>
#include <Protocol/Calibration.h>

#include "ControllerLink.h"
#include "HostClock.h"
#include "MotionClaims.h"
#include "MotionClock.h"
#include "MotionLimits.h"
#include "MotionPorts.h"
#include "MotionPose.h"
#include "MotionScanTimes.h"
#include "ThreadMeter.h"

namespace PortPipe {
class Link;
struct OutPort;
struct InPort;
} // namespace PortPipe

// The motion stream of one controller: a native thread that owns both lanes,
// the trigger queue and the controller clock. Spec:
// docs/spec/controller/serial-protocol.md and the motion-stream plan.
namespace Motion {

constexpr uint8_t CAMERA_C = Packet::CAM_C, CAMERA_L = Packet::CAM_L,
                  CAMERA_R = Packet::CAM_R;

using Packet::Profile;
constexpr int PROFILES = 2;

const char *faultName(Fault f);

// What one eye looks at. A named track replaces `target` when it is applied.
// A request the planner refuses, for leaving the range or for a malformed
// shape: its fault, the lane and the visit index (-1: none).
struct Refusal {
  Fault fault = Fault::None;
  int lane = -1;
  int32_t index = -1;
  // A newer request of its eyes came before its search ended; nothing changed.
  bool superseded = false;
};

// What became of a follow: refused, or flown this far short of its target,
// command volts asked less flown per eye and axis.
struct Followed : Refusal {
  Vec2 shortVolts[2];
};

struct Aim {
  Target target = Target::code({});
  std::optional<uint32_t> track;
};

// How a sweep's tolerance is chosen (Lane::sweeps).
struct SweepRule {
  double toleranceD = 0;
  uint32_t leastUs = 0;
};

// One period of a scan as the planner draws it. Times are from the period
// start in mirror time. A sweep is where the modelled mirror holds a row's
// line (Lane::sweeps); it may run on past the period's end. A ring is one
// sweep.
struct ScanTiming {
  uint32_t periodUs = 0;
  uint16_t rows = 0;
  uint32_t rowUs = 0;
  // Gap between rows, and after the last row before the period repeats.
  uint32_t turnUs = 0, backUs = 0;
  std::vector<Shape::Sweep> sweeps;
  double validFraction = 0;
  // The size drawn, as a part of the size asked for.
  double reach = 1;
  // The tolerance the sweeps hold and the largest predicted departure of the
  // mirror from the rows' lines inside them.
  Lane::Residual residual;
  // The turns are the kernel's minimum-time turns.
  bool fastest = false;
};

struct Program {
  enum class Kind : uint8_t { Idle, Follow, Scan };
  Kind kind = Kind::Idle;
  Aim aim;
  Shape shape;
  int64_t phaseAnchorNs = 0;
  // A new period: the scan goes on, at the instant it is accepted, as far
  // through `toUs` as one of `fromUs` from `phaseAnchorNs` is then. Accepting
  // it moves the anchor so.
  struct Carry {
    uint32_t fromUs, toUs;
  };
  std::optional<Carry> carry;
  // Raster turns at the lane's limits; a nonzero period is kept.
  std::optional<uint32_t> fastestPeriodUs;
  // How far the mirror may be from a row's line inside its sweep, d; 0: the
  // least that holds half of every row.
  double sweepToleranceD = 0;
  // Draws `shape` on the rows and turns last found for its raster, at any
  // centre, size or axis, where they draw it: nothing is searched.
  bool keepTurns = false;
  // What is drawn of `shape` (Lane::closest), valid for one calibration and
  // profile.
  struct Prepared {
    uint64_t generation;
    Profile profile;
    Shape shape;
    // How long drawing it through its landing and a period took when checked.
    double drawUs = 0;
  };
  std::optional<Prepared> prepared;
  // The timing of `shape` as drawn, valid for one calibration and profile.
  struct Timed {
    uint64_t generation;
    Profile profile;
    ScanTiming timing;
  };
  std::optional<Timed> timed;
};

struct VisitRequest {
  uint32_t id = 0;
  uint8_t eyes = LEFT | RIGHT;
  Aim aim;
  Shape shape;
  int64_t phaseAnchorNs = 0;
  uint32_t settleUs = 0, dwellUs = 0;
  uint8_t cameras = 0; // 0: the cameras of `eyes`
  // Per eye (L, R); 0: `dwellUs`. Each camera gets its own trigger and the
  // window lasts the longest.
  uint32_t pulseUs[2] = {0, 0};
  // The window opens on a boundary codeAnchorNs + k * codePeriodUs (default
  // anchor: phaseAnchorNs), at most `deadlineUs` after the eyes have settled
  // and the cameras are free; otherwise the visit is skipped this round.
  uint32_t codePeriodUs = 0;
  int64_t codeAnchorNs = 0;
  uint32_t deadlineUs = NO_DEADLINE;
  // A raster's minimum-time turns at each lane's limits.
  bool fastest = false;
  double sweepToleranceD = 0;
  // Per eye (L, R): what a visit draws (Lane::closest), valid for one
  // calibration and profile, and a raster's timing.
  struct Drawn {
    uint64_t generation;
    Profile profile;
    Shape shape;
    ScanTiming timing;
  };
  // Found again for a recalibration.
  mutable std::optional<Drawn> drawn[2];

  std::optional<uint32_t> turns() const { return fastest ? std::optional<uint32_t>(0) : std::nullopt; }
  // A coded visit's window holds one code period.
  SweepRule sweepRule() const { return {sweepToleranceD, codePeriodUs}; }
};

// One trigger, or with `everyUs` one every `everyUs` from the first until
// `count` have fired (0: until cancelled). A repeating trigger fires only
// while its lanes are on their path, unless `always`; with `throughTransfers`
// it starts there, or at once beside such a request of its cameras that has,
// and then fires on through the transfers between scans.
// A single trigger opens at `atNs`; a repeating one without it starts at the
// first slot it can take.
struct ExposeRequest {
  uint8_t cameras = 0;
  uint32_t pulseUs = 0;
  std::optional<int64_t> atNs;
  uint32_t afterSettleUs = 0;
  uint32_t everyUs = 0;
  uint32_t count = 0;
  bool always = false, throughTransfers = false;
  // Repeating requests this one takes over from: their triggers not yet on
  // the controller are dropped, and this one opens after the rest.
  std::vector<uint64_t> replaces;
  // The caller's labels, carried by its exposure records and events.
  uint32_t slot = ExposureEvent::UNLABELLED, program = ExposureEvent::UNLABELLED;
};

// How far a frame's stamp may be off: that far from an exposure window it is
// still that window's frame (the exposure-matched bricks' rule), and that far
// ahead of the host clock it is still taken.
constexpr int64_t POSE_MATCH_NS = 2'000'000;

struct TrackInput {
  Vec2 direction, velocity;
  double distanceMm = PARALLEL;
  int64_t atNs = 0;
  uint32_t maxAgeUs = 1'000'000;
};

struct TrackEntry {
  TrackInput input;
  uint64_t update;
};

// The newest sample of each target. The planner, running behind, corrects only
// the sample it was given: a newer one stands, and a dropped target stays gone.
class TrackTable {
public:
  void sample(uint32_t id, const TrackEntry &entry) { newest_[id] = entry; }
  void drop(uint32_t id) { newest_.erase(id); }
  /** Puts `flown` in the place of sample `update`, or nothing. */
  void correct(uint32_t id, uint64_t update, const std::optional<TrackEntry> &flown) {
    const auto it = newest_.find(id);
    if (it == newest_.end() || it->second.update != update)
      return;
    if (flown)
      it->second = *flown;
    else
      newest_.erase(it);
  }
  std::map<uint32_t, TrackInput> all() const {
    std::map<uint32_t, TrackInput> inputs;
    for (const auto &[id, entry] : newest_)
      inputs.emplace(id, entry.input);
    return inputs;
  }

private:
  std::map<uint32_t, TrackEntry> newest_;
};

struct CalibrationInput {
  EyeModel eyes[2];
  Geometry geometry;
  // Per profile and eye: the limits the controller enforces at arrival,
  // and the command-to-mirror plant per d axis (ideal without a mirror
  // model).
  Limits limits[PROFILES][2] = {{baselineLimits(), baselineLimits()},
                                {liftedLimits(), liftedLimits()}};
  Mirror::Plant plants[PROFILES][2][2];
  // Per eye, the range the controller clamps its brakes to: its own, below
  // any narrower `limits.rangeD`.
  int16_t controllerRange[2] = {baselineLimits().range_d, baselineLimits().range_d};
  // Per eye and d axis, the record's range of resonance and Q.
  Mirror::Spread spreads[2][2];
  double blendPeriods = 0;
  // Per eye, volts to the fovea-to-wide homography; null without one.
  std::shared_ptr<const SteeringMap> steering[2];
  std::string id;
  uint64_t generation = 0;
};

// The plants, limits and brake range the controller runs with the L and R
// mirror records: the baseline filter setting, or the lifted one both mirrors
// share (the lower record setting, capped); each record's voltage limit caps
// the range in both profiles, its headroom the lifted profile's.
void applyMirrors(const ::Calibration::Mirror (&records)[2], CalibrationInput &calibration);

LaneConfig laneConfig(const CalibrationInput &calibration, Profile profile, int eye,
                      double quality = 1, bool scanTurns = true);
// How far the command of an unmodelled profile leads the mirror.
uint32_t leadOf(const CalibrationInput &calibration, Profile profile);
// The timing of `ref`, drawn for `asked`. The fault of the lane drawing it
// when it cannot.
Fault scanTiming(const Lane &lane, const Reference &ref, const Shape &asked, uint32_t leadUs,
                 bool fastest, SweepRule rule, ScanTiming &out);

struct SentSegment {
  uint32_t seq;
  uint64_t tUs;
  Point16 p0;
  Segment segment;
};

// Intended mirror position, d, on a grid of MIRROR_STEP_US in mirror time.
struct MirrorSample {
  uint64_t tUs;
  Vec2 d;
  // Where the plan meant the mirror to be when it was sent; NaN unknown.
  Vec2 planned{std::nan(""), std::nan("")};
};
constexpr uint32_t MIRROR_STEP_US = 200;

struct EyeExposure {
  bool present = false;
  uint32_t pulseUs = 0;
  uint64_t riseUs = 0, fallUs = 0;
  int64_t riseNs = 0, fallNs = 0;
  uint32_t seqAtRise = 0, seqAtFall = 0;
  Point16 atRise, atFall;
  // Commanded path from one mirror lag before opening to closing.
  std::vector<SentSegment> segments;
  // Intended mirror path over the window, one sample beyond each end.
  std::vector<MirrorSample> mirror;
  // Mirror behind command on a constant-velocity path, per d axis.
  Vec2 lagUs;
  // A raster visit's sweep tolerance, d; 0 otherwise.
  double sweepToleranceD = 0;
  // The size drawn, as a part of the size asked for.
  double reach = 1;
  // The modelled mirror's largest departure over the window from the path a
  // visit was asked to draw, or else from the plan; negative: not modelled.
  double residualD = -1, residualRad = -1;
  bool intended = false;
  Vec2 intendedAngle, intendedVolts;
  // The target alone, the shape's centre.
  Vec2 centerAngle;
  std::vector<uint64_t> trackUpdates;
  // On a track: the direction it was predicted at the window's middle, and
  // how old its sample was then.
  bool tracked = false;
  Vec2 trackDirection;
  double trackAgeUs = 0;
  // A sample moved inward to keep its path or shape in the range: where it
  // was measured, less where it was drawn, at the window's middle, rad.
  bool trackShifted = false;
  Vec2 trackShift;
};

struct ExposureRecord {
  enum class Origin : uint8_t { Visit, Request };
  uint32_t id = 0, frameId = 0;
  uint8_t cameras = 0;
  Protocol::Status status = Protocol::Status::Ok;
  uint64_t triggerUs = 0, releaseUs = 0;
  int64_t triggerNs = 0, releaseNs = 0;
  uint64_t plannedOpenUs = 0;
  uint32_t pulseUs = 0;
  EyeExposure eyes[2];
  uint16_t maxLateWriteUs = 0;
  Origin origin = Origin::Request;
  uint32_t visitId = 0;
  // A visit's gap from its eyes closing the window before, what held it
  // past the gap asked for, and the distortion predicted for its window,
  // rad; negative in rounds not predicted.
  uint32_t jumpUs = 0;
  Bound jumpBound = Bound::None;
  double strayRad = -1;
  uint64_t requestId = 0;
  // Index of this trigger within a repeating request.
  uint32_t occurrence = 0;
  // The request's labels; for a visit, its index in the list and the list.
  uint32_t slot = ExposureEvent::UNLABELLED, program = ExposureEvent::UNLABELLED;
  // A visit skipped this round, with the reason; it never reached the
  // controller.
  bool skipped = false;
  // A Timeout of a trigger planned sooner after the camera's previous close
  // than a camera with no readout is assumed to frame (reason "readout").
  bool unpaced = false;
  // A trigger the controller took whose record never came (its push lost
  // on the wire): status "Unrecorded".
  bool unrecorded = false;
  // The modelled mirror left its path inside the window (status "OffPath",
  // reason with the largest deviation), or a camera's strobe opened later
  // or closed sooner than the trigger by more than a tolerance (status
  // "Late" or "Short").
  bool offPath = false;
  enum class Strobe : uint8_t { Ok, Late, Short } strobe = Strobe::Ok;
  std::string reason;
  std::string calibrationId;
  Profile profile = Profile::Baseline;
};

using ExposureRecordPtr = std::shared_ptr<ExposureRecord>;
constexpr const char *RECORD_TAG = "motion-record";

struct FaultRecord {
  enum class Source : uint8_t { Controller, Planner };
  Source source = Source::Planner;
  std::string kind;
  int lane = -1;
  uint16_t count = 1;
  uint64_t atUs = 0;
  int64_t atNs = 0;
  uint32_t seq = 0;
  int32_t value = 0;
  std::string detail;
  // The refused visit's index in its list; -1 when none applies.
  int32_t index = -1;
  // A requested program refused when drawn: the revision the lane keeps.
  std::optional<uint64_t> kept;
  // The planner stopped both eyes by itself; Stream::stopSeen() answers it.
  bool stop = false;
};

// The profile last asked for, which a STATE read since overrides.
class AskedProfile {
public:
  void ask(Profile profile, int64_t atNs) {
    profile_ = profile;
    atNs_ = atNs;
  }
  // The controller runs `profile`, read at `readNs`: false when that is older
  // than what was asked for.
  bool reported(Profile profile, int64_t readNs) {
    if (readNs < atNs_)
      return false;
    profile_ = profile;
    return true;
  }
  Profile now() const { return profile_; }

private:
  Profile profile_ = Profile::Baseline;
  int64_t atNs_ = 0;
};

struct EyePose {
  bool valid = false;
  bool held = false; // past the last queued segment
  Vec2 d;            // d units
  Vec2 rate;         // d/µs
  // The intended mirror position at the same time.
  bool mirrorValid = false;
  Vec2 mirror, mirrorRate;
  // Own angles (rad) of `d` and `mirror` under the eye model; empty for a raw model.
  std::optional<Vec2> angles, mirrorAngles;
};

struct PoseAt {
  double controllerUs = 0;
  EyePose eyes[2];
};


struct LaneMetrics {
  std::string state;
  // minDepthUs: since the previous probe; -1 when the lane did not stream.
  double depthUs = 0, minDepthUs = -1;
  uint32_t playingSeq = 0, tailSeq = 0, free = 0, inFlight = 0;
  Vec2 lagUs;
  // The accepted program: "idle", "follow", "scan" or "tour"; `revision`
  // counts the programs the lane accepted.
  std::string program = "idle";
  uint64_t revision = 0;
  // How the scan is sent: "streamed" segment by segment, "repeated" by laps of
  // `lapSegments`, or "too long" for the controller to hold a lap of.
  std::string laps = "streamed";
  uint32_t lapSegments = 0;
  // Largest |command| per axis along the segments planned for the program
  // so far.
  Vec2 commandPeakVolts;
  std::optional<ScanTiming> timing;
  // The range and slew the planner holds the lane to in the active profile,
  // and the farthest it moves to without its longest transfer (LaneConfig::edge).
  double rangeVolts = 0, slewVoltsPerMs = 0, edgeVolts = 0;
};

// From stamping "now" to sending the replacement head. Maxima since the
// previous probe.
struct PlanningMetrics {
  uint64_t count = 0;
  double lastUs = 0, maxUs = 0, meanUs = 0;
  // Shape preparation (minimum-time turns) before the stamp.
  double prepareMaxUs = 0;
  // Planning a replacement on copies of the lanes before accepting it.
  double trialMaxUs = 0;
  // Splice lead in use: the configured lead, raised after Late refusals,
  // plus the expected planning time.
  double leadUs = 0;
  // A planner-loop stall and a reply delay a moving queue holds past the
  // lead.
  double reserveUs = 0;
  // The longest recent wait for a SEGMENTS reply (or, lost, for the STATE
  // that tells what it left queued), decaying.
  double replyUs = 0;
};

struct Metrics {
  Meter::Snapshot loop;
  ClockModel::Summary clock;
  bool settling = false; // something waits for the clock pair for longer than it may
  LaneMetrics lanes[2];
  uint64_t replans = 0, lateRetries = 0, underruns = 0, restarts = 0,
           faults = 0, segmentPackets = 0, segments = 0, triggerPackets = 0,
           statePackets = 0, exposures = 0, skipped = 0, unpaced = 0, offPath = 0,
           strobeLate = 0, trackShifts = 0, unrecorded = 0, clamps = 0;
  // Exposure records and events whose reader fell behind, dropped oldest first.
  uint64_t exposureRecordsDropped = 0;
  uint32_t triggersQueued = 0;
  uint32_t links = 0, repeats = 0;
  uint64_t windowsMissed = 0, triggerHorizonUs = 0;
  bool streaming = false, enabled = false, hostAlive = true;
  Profile profile = Profile::Baseline;
  PlanningMetrics planning;
  // Controller loop counters, maxima since the previous probe.
  uint32_t maxLoopGapUs = 0, tickJitterUs = 0, maxLateWriteUs = 0;
  // Lifted profile: peak modelled guard envelope use per lane since the
  // previous probe, 1/1000 of the envelope; 0 in the baseline profile.
  uint16_t envelopePeak[2] = {0, 0};
};

class Journal;

/**
 * Inputs are posted to the thread and return at once. A JS object or a
 * native brick may drive it; handlers run on the stream thread and must not
 * block.
 */
class Stream {
public:
  using Ptr = std::shared_ptr<Stream>;
  using LinkPtr = std::shared_ptr<PortPipe::Link>;

  struct Options {
    uint32_t leadUs = 3000;
    uint32_t trackedDepthUs = 60'000;
    uint32_t periodicDepthUs = 200'000;
    // Laps of a scan the controller is granted ahead, by repeating the first:
    // how long it scans on past this thread.
    uint32_t repeatedDepthUs = 1'000'000;
    // Whether a settled scan is repeated by the controller, or every lap sent.
    bool repeatLaps = false;
    // The planner-loop stall a moving queue survives at least.
    uint32_t reserveUs = 60'000;
  };

  Stream(Controller::Link::Ptr link, Options options);
  ~Stream();
  Stream(const Stream &) = delete;
  Stream &operator=(const Stream &) = delete;

  static Ptr open(Controller::Link::Ptr link, Options options) {
    return std::make_shared<Stream>(std::move(link), options);
  }

  void setCalibration(CalibrationInput calibration);
  // The profile the controller granted. The stream also reads it from
  // STATE; a change replans both lanes from rest.
  void setProfile(Profile profile);
  // From the next lap on, on each lane.
  void setRepeatLaps(bool on);
  // Returns the update ID carried by exposure records.
  uint64_t setTrack(uint32_t id, const TrackInput &track);
  void dropTrack(uint32_t id);
  // Shortest time from a camera's close to its next open, per camera (C, L,
  // R). Tour triggers wait for it; a request inside it is an Overlap.
  void setReadout(const PerCamera &readoutUs);
  // `eyes` is LEFT, RIGHT or both; aim[e] is used for each eye in `eyes`.
  // A still target past an eye's edge is flown at the edge, and `shortVolts`
  // says how far short; one the planner refuses changes nothing.
  Followed follow(uint8_t eyes, const Aim (&aim)[2]);
  // How far short of the still target it stands on, by a call or a setpoint,
  // eye `e` is flown under the calibration and profile of now, command volts;
  // zero without one.
  Vec2 shortfall(int e) const;

  // A request's place among those of its eyes. The newest scan, visit list,
  // follow, hold or halt of an eye wins, and closing beats all: an older one
  // still searching is dropped (Refusal::superseded). An exposure waits for no
  // search: it opens over what the lanes draw then.
  // spec: docs/spec/orchestration/motion-stream.md#searches
  struct Claim {
    uint8_t eyes;
    ClaimCounts of;
    // The tracks as they were then: what a search is judged on, however far
    // they move while it lasts.
    std::map<uint32_t, TrackInput> tracks;
  };
  Claim claim(uint8_t eyes);
  // As a request made now that supersedes none: only a later halt or hold
  // takes its eyes.
  Claim joining(uint8_t eyes) const;
  Refusal follow(const Claim &claim, const Aim (&aim)[2]);
  // Known: only looks up what was found before, and answers none, changing
  // nothing, when that takes a search. Search: up to a second; off the
  // threads that must not wait.
  enum class Find : uint8_t { Known, Search };
  std::optional<Refusal> scan(const Claim &claim, Program (&program)[2], Find find);
  std::optional<Refusal> visits(const Claim &claim, std::vector<VisitRequest> &list, bool repeat,
                                Jumps jumps, Find find);
  // Claims, searches and starts in one call.
  Refusal scan(uint8_t eyes, Program (&program)[2]);
  Refusal visits(std::vector<VisitRequest> list, bool repeat, Jumps jumps = {});
  // Finds what scan() draws of the programs and keeps it, on any thread: a
  // scan() of the same is then Known.
  Refusal prepareScan(uint8_t eyes, Program (&program)[2]) const;
  Refusal prepareVisits(std::vector<VisitRequest> &list, double quality) const;
  // Returns the request ID carried by the exposure records.
  uint64_t expose(const ExposeRequest &request);
  // Drops the request's triggers not yet frozen on the controller.
  void cancelExposure(uint64_t requestId);
  // Both eyes: the controller brakes both lanes and drops every trigger.
  // One eye: a planned brake of that lane alone, dropping the triggers and
  // repeating requests of its camera; the other lane goes on.
  void halt(uint8_t eyes = LEFT | RIGHT);
  // A planned stop on each lane's intended mirror pose now; triggers stay.
  void hold(uint8_t eyes);
  // The host has handled a fault that is a `stop`. Until then the stream
  // refuses every follow, scan and visit list (Refusal::superseded) and takes
  // no setpoint; a setpoint link made meanwhile ends here.
  void stopSeen();

  // A brick's OUT port feeding track `id` (TRACK_TAG) or the follow
  // setpoint of `eyes` (SETPOINT_TAG) on its link thread, without JS.
  // Releasing the link detaches it; close() releases every link. A halt, a
  // hold, hostStale or closed ends the setpoint links of its eyes for good:
  // motion resumes only by a new command or a new link.
  LinkPtr linkTrack(uint32_t id, const PortPipe::OutPort &source);
  LinkPtr linkSetpoint(uint8_t eyes, const PortPipe::OutPort &source);
  // A brick's IN port (EXPOSURE_TAG) receiving an event for every exposure
  // of `camera` that fired, on its link thread.
  LinkPtr linkExposures(uint8_t camera, const PortPipe::InPort &sink);
  // An IN port (RECORD_TAG) receiving every exposure record, in order, on its
  // link thread.
  LinkPtr linkRecords(const PortPipe::InPort &sink);
  // A brick's IN port (POSE_TAG) reading the intended mirror pose of `eye`
  // (LEFT or RIGHT) at any host time, with the steering map in force.
  LinkPtr linkPose(uint8_t eye, const PortPipe::InPort &sink);
  // Halts, stops the thread and leaves both lanes at rest. Idempotent.
  void close();

  // One round of the stream thread: the inputs and replies waiting, then a
  // service. False once closing. Called by the clock's owner when the clock
  // is stepped, else by the stream's own thread.
  bool cycle();

  std::optional<PoseAt> poseAt(int64_t hostNs) const;
  Metrics probe() const;

  [[nodiscard]] Controller::Listeners<ExposureRecord>::Subscription
  onExposure(Controller::Listeners<ExposureRecord>::Handler handler);
  [[nodiscard]] Controller::Listeners<FaultRecord>::Subscription
  onFault(Controller::Listeners<FaultRecord>::Handler handler);

  // Called on the stream thread every Link::HOST_PROBE_NS; it must arrange for
  // hostAlive(). A host that leaves one unanswered for
  // Link::HOST_STALE_NS halts the stream, so the lease lapses with it.
  void setHostProbe(std::function<void()> probe);
  void hostAlive();

  // Test only: the thread sleeps `ms` between its inputs and its service,
  // `times` times, `everyMs` apart.
  void stall(uint32_t ms, uint32_t everyMs = 0, uint32_t times = 1);

private:
  struct Inbox;
  struct Planner;
  struct Inlet;
  struct Delivery;

  enum class Source : uint8_t { Call, Link };
  // A later input of the same nonzero `key`, with no other input between
  // them, supersedes it.
  void post(std::function<void(Planner &)> command, Source source = Source::Call, uint64_t key = 0);
  uint64_t submitTrack(uint32_t id, const TrackInput &track, Source source, std::function<void(bool)> answer = {});
  void submitFollow(const Claim &claim, const Aim (&aim)[2], Source source);
  // Keeps the link `connect` makes while the stream is open; drops closed ones.
  LinkPtr adopt(const std::function<LinkPtr()> &connect);
  template <class P>
  LinkPtr link(const PortPipe::OutPort &source, const char *tag, const std::string &port,
               std::function<void(Stream &, const P &)> deliver);
  int64_t hostNow() const { return host_.nowNs(); }
  void run();
  // The HALT a closing stream leaves behind; ready once it is answered.
  std::future<void> haltLast();
  void sleepStall();
  // What each lane draws; none when `find` is Known and it was never found.
  std::optional<Refusal> draw(Find find, const Claim &claim, Program (&programs)[2]) const;
  std::optional<Refusal> draw(Find find, const Claim &claim, std::vector<VisitRequest> &list, double quality) const;
  std::map<uint32_t, TrackInput> tracks() const;
  // Draws until the claim is superseded or the calibration held still
  // meanwhile, then hands the claim's current eyes to `accept`: those of
  // `together`, all of them or none.
  std::optional<Refusal> request(const Claim &claim, uint8_t together,
                                 const std::function<std::optional<Refusal>()> &draw,
                                 const std::function<void(uint8_t)> &accept);
  // The claim's eyes no newer request took. Holds claimMtx_.
  uint8_t current(const Claim &claim) const;
  std::pair<uint64_t, Profile> configured() const;
  std::optional<Fault> timed(Find find, int e, const Reference &ref, const Shape &asked, bool fastest, SweepRule rule,
              double quality, bool scanTurns, Program::Timed &out) const;
  // The planner's refusal of `ref` on eye `e`; fills `prepared` with what is
  // drawn of it.
  std::optional<Refusal> check(Find find, int e, Reference ref, std::optional<uint32_t> fastest,
                std::optional<Program::Prepared> &prepared, double quality, bool scanTurns,
                bool keepTurns = false) const;
  Target resolve(const Aim &aim, const std::map<uint32_t, TrackInput> &tracks) const;
  // Those of `eyes` that a request which made the claims `of` may still move:
  // no stop came since.
  uint8_t movable(uint8_t eyes, const ClaimCounts &of) const;
  // What the eyes stand on now: the follows of `programs`, or nothing, of the
  // eyes still movable.
  void stand(uint8_t eyes, const ClaimCounts &of, const std::array<Program, 2> *programs = nullptr);
  // What a halt, a hold, hostStale and closed do: ends the eyes' setpoint
  // links and takes back what was asked before. Its claims.
  ClaimCounts stop(uint8_t eyes);
  // A lane at rest as the calibration and the profile last asked for make it.
  Lane laneNow(int e) const;
  // The lane's refusal of a target outside its range; given `shortVolts`, a
  // still one is taken to the edge (Lane::toEdge) and never outside.
  Fault reach(int e, Target target, Vec2 *shortVolts = nullptr) const;
  // The first of `eyes` that cannot reach its aim; no fault when all can.
  Refusal unreachable(uint8_t eyes, const Aim (&aim)[2], Vec2 *shortVolts = nullptr) const;

  const Controller::Link::Ptr link_;
  HostClock &host_;
  const Options options_;
  const std::shared_ptr<Inbox> inbox_;
  ClockModel clock_;

  mutable std::mutex scanTimesMtx_;
  std::optional<ScanTimes> scanTimes_;
  // The anchor of `p` from which its new period carries its phase on now.
  int64_t carried(const Program &p, int64_t nowNs) const;

  // What scan() found for an eye, calibration, profile, requested period and
  // shape: what is drawn of it or its refusal, and the timing. Keyed without
  // a Volts centre, which moves the drawn path without changing its turns or
  // sweeps.
  struct ScanMemo {
    std::optional<Shape> shape;
    Fault fault = Fault::None;
    std::optional<ScanTiming> timing;
  };
  mutable std::mutex scansMtx_;
  mutable std::map<std::vector<double>, ScanMemo> scans_;
  // The shape last found per eye, raster and period, wherever it was centred.
  mutable std::map<std::vector<double>, Shape> turns_;

  mutable std::mutex claimMtx_;
  Claims claims_;

  mutable std::mutex configMtx_;
  CalibrationInput calibration_;
  Profile profile_ = Profile::Baseline;
  // `profile_` once the planner has taken the profile last asked for.
  AskedProfile askedProfile_;
  std::optional<Aim> standing_[2];
  Halts stopped_;
  TrackTable tracks_;
  StampGate trackStamps_{POSE_MATCH_NS};

  const std::unique_ptr<Journal> journal_;

  // Of each eye's camera, for the pose link.
  mutable std::mutex windowsMtx_;
  ExposureWindows windows_[2]{ExposureWindows{POSE_MATCH_NS}, ExposureWindows{POSE_MATCH_NS}};

  mutable std::mutex metricsMtx_;
  Metrics metrics_;
  std::unique_ptr<Meter::ThreadMeter> meter_;

  std::atomic<uint64_t> nextTrackUpdate_{1}, nextRequest_{1};
  mutable std::atomic<bool> planningProbed_{false};
  std::atomic<int64_t> hostAliveNs_;
  // An underrun while the planner does not run is told of by the link's
  // thread, for the planner cannot: when it last ran, and whether the stall
  // since was told of.
  struct Served {
    std::atomic<int64_t> atNs;
    std::atomic<bool> told = false;
  };
  const std::shared_ptr<Served> served_;
  struct Stalls {
    uint32_t ms = 0, times = 0;
    int64_t everyNs = 0, nextNs = 0;
  };
  std::atomic<bool> stalling_{false};
  std::mutex stallMtx_;
  Stalls stalls_;
  std::mutex probeMtx_;
  std::function<void()> probe_;

  const std::shared_ptr<Controller::Listeners<ExposureRecord>> exposures_ =
      std::make_shared<Controller::Listeners<ExposureRecord>>();
  const std::shared_ptr<Controller::Listeners<FaultRecord>> faults_ =
      std::make_shared<Controller::Listeners<FaultRecord>>();

  Controller::Listeners<Packet::Exposure>::Subscription exposureSub_;
  Controller::Listeners<Packet::Fault>::Subscription faultSub_;
  Controller::Listeners<Packet::State>::Subscription stateSub_;
  Controller::Listeners<std::string>::Subscription closedSub_;

  // Exposure events per camera: C, L, R.
  const PortQueue<ExposureEvent::Ptr>::Ptr exposureOut_[3] = {
      PortQueue<ExposureEvent::Ptr>::create(), PortQueue<ExposureEvent::Ptr>::create(),
      PortQueue<ExposureEvent::Ptr>::create()};

  const PortQueue<ExposureRecordPtr>::Ptr recordsOut_ = PortQueue<ExposureRecordPtr>::create();
  std::atomic<int> recordLinks_{0}; // records are copied out while there is one

  const std::shared_ptr<Inlet> inlet_;
  mutable std::mutex linksMtx_;
  std::vector<LinkPtr> links_;
  // Halts and holds so far, per eye; a setpoint link ends with the next one.
  std::atomic<uint32_t> revoked_[2] = {0, 0};
  // The planner stopped by itself and the host has not seen it.
  std::atomic<bool> stopUnseen_{false};

  std::mutex closeMtx_;
  bool closed_ = false;
  std::thread thread_;
  // Last: what it refers to outlives it.
  std::unique_ptr<Planner> planner_;
};

} // namespace Motion
