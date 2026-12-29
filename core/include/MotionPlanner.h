// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <algorithm>
#include <array>
#include <atomic>
#include <cmath>
#include <condition_variable>
#include <deque>
#include <functional>
#include <iterator>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <utility>
#include <vector>

#include "MotionDelivery.h"
#include "MotionFeeder.h"
#include "MotionJournal.h"
#include "MotionRecords.h"
#include "MotionRepair.h"
#include "MotionScanTimes.h"
#include "MotionStream.h"
#include "MotionTracks.h"
#include "MotionTriggers.h"

namespace Motion {

namespace L = Protocol::Limits;
using Controller::Failure;
using Protocol::Status;

// The lead doubles up to this while heads come too late.
constexpr uint32_t MAX_LEAD_US = 50'000;
constexpr uint64_t HEAD_HORIZON_US = 8000, TOUR_HEAD_US = 30'000;
// The most of a period a program call draws before it is accepted.
constexpr uint64_t CHECK_SPAN_US = 200'000;
// The highest voltage a target may have: on the way back to d it does not round past the range.
inline double reachVolts(double d) { return std::nextafter(dToVolts(d), 0); }
// The reported mirror starts from rest this long before its first sample,
// and keeps its states this long behind.
constexpr uint64_t WARM_US = 250'000, KEEP_US = 300'000;
// A first guess of what a recalibrating replan takes, µs.
constexpr double RECALIBRATE_COST_US = 10'000;
// A program the planner faulted on is retried from rest after a backoff
// that doubles while it keeps failing and resets once it has run clean.
constexpr int64_t RETRY_FIRST_NS = 100'000'000;
// Restarts closer together than RESTART_CLEAN_NS wait a backoff that
// doubles from RESTART_FIRST_NS up to RESTART_MAX_NS.
constexpr int64_t RESTART_FIRST_NS = 50'000'000, RESTART_MAX_NS = 1'000'000'000,
                  RESTART_CLEAN_NS = 2'000'000'000;
inline uint8_t camerasOf(uint8_t eyes) {
  return (eyes & LEFT ? CAMERA_L : 0) | (eyes & RIGHT ? CAMERA_R : 0);
}

inline Track trackFrom(uint32_t id, const TrackInput &in, const ClockModel &clock,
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
inline Target unsampled(uint32_t id) {
  Track t;
  t.id = id;
  return Target::tracked(t);
}

// Whether a packet refused for `status` is a fault to report: one that came late,
// or to an output that is off or a queue that has moved on, only restarts its lane.
inline bool blamed(Status status) {
  return status != Status::Late && status != Status::Busy && status != Status::Disabled && status != Status::Gap;
}

// The lanes that a fault of the controller stopped, which must restart: that of
// an underrun or a late splice, both for a late tick, none for any other.
inline uint8_t stoppedBy(Packet::FaultKind kind, int lane) {
  switch (kind) {
  case Packet::FaultKind::Underrun:
  case Packet::FaultKind::LateSplice:
    return lane >= 0 ? uint8_t(1 << lane) : 0;
  case Packet::FaultKind::LateTick:
    return LEFT | RIGHT;
  default:
    return 0;
  }
}

// Whether `p` follows a track that has no sample yet.
template <class Tracks> bool awaitsTrack(const Program &p, const Tracks &tracks) {
  return p.kind == Program::Kind::Follow && p.aim.track && !tracks.count(*p.aim.track);
}

// The lane stops from `at` on and stays where it lands: the target it then has.
inline Target stay(Lane &lane, uint64_t at) {
  lane.hold(at);
  return Target::code(lane.at(double(lane.landing(double(at)))));
}

// A lane turns as a visit does while a tour flies, and as a scan does without one.
inline void draws(Lane &lane, bool tour, double quality) {
  lane.setQuality(quality);
  lane.setScanTurns(!tour);
}

inline uint64_t anchorFrom(int64_t hostNs, const ClockModel &clock, uint32_t leadUs = 0) {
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

// Schedules the calling thread ahead of ordinary ones.
void raisePriority();

// What a link's sink reaches the stream through; close() severs it, so a
// link never holds the stream.
struct Stream::Inlet {
  std::mutex mtx;
  Stream *stream;
};

// Thread-owned planning state. Nothing here is touched from another thread.
struct Stream::Planner : TriggerSchedule::Host {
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

  // What the next replan does for a lane: the most asked for since the last.
  enum class Replan {
    None,
    Bind,   // binds track samples into the visits planned; the tour keeps its timing
    Splice, // draws the program it has again
    Apply,  // takes its program again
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
    LaneQueue queue;
    LaneRepair repair;
    Replan asked = Replan::None;
    bool recalibrate = false;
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
    // The pose the controller holds, from its ACK or STATE.
    std::optional<Point16> rest;
    bool braking = false;
    // A controller brake from `t0` whose rest pose a STATE asked for after
    // `reportedNs` gives; `hold` when the lane stopped where it was.
    struct Brake {
      uint64_t t0;
      bool hold;
      int64_t reportedNs;
    };
    std::optional<Brake> brake;
    // Its program has drawn since the lane last started, stopped or faulted.
    bool live = false;
    // Braked to rest on a planner fault until `retryAtNs`.
    bool faulted = false;
    int64_t retryAtNs = 0, retriedAtNs = 0, backoffNs = RETRY_FIRST_NS;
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

    void ask(Replan r) { asked = std::max(asked, r); }
  };

  // A replacement planned on copies of the lanes: the first fault, its lane
  // (-1: both) and the offending visit.
  struct Trial {
    Fault fault = Fault::None;
    int lane = -1;
    int32_t index = -1;
  };

  struct TrackEntry {
    TrackInput input;
    uint64_t update;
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
  std::vector<VisitRequest> visitTable;
  uint64_t visitGen = 0;
  size_t rotation = 0;
  // A follow or scan replaced the tour and is not applied yet: a refusal at
  // its splice resumes the tour.
  bool resumable = false;
  Profile profile = Profile::Baseline;
  int64_t grantedNs = 0;
  HeadLead headLead;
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
  void dropVisits();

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
  // A replan that recalibrates a lane brakes it under the old plant and
  // starts the new one: its own, longer, estimate.
  double recalibrateCostUs = RECALIBRATE_COST_US;
  PlanningMetrics planning;
  double planningSumUs = 0;
  Delivery delivery;
  Reserve reserve;
  ExposureJoiner joiner;
  TriggerSchedule triggers;
  PerCamera readout{};
  Restarts restarts{RESTART_FIRST_NS, RESTART_MAX_NS, RESTART_CLEAN_NS};
  // Of a tour whose services lag past the deepest reserve.
  StarvedTour starved{RESTART_FIRST_NS, RESTART_CLEAN_NS};
  // The opening halt was answered; it starts once the clock pair is tight.
  bool answered = false;
  // Exposure requests that wait for the pair, and since when anything does.
  std::vector<std::pair<uint64_t, ExposeRequest>> waiting;
  int64_t settlingNs = 0;
  bool settling = false; // for longer than CLOCK_WAIT_NS
  bool started = false, haltInFlight = false, enabled = false;
  bool stateInFlight = false, stateWanted = false;
  int64_t lastStateNs = 0, lastStateSentNs = 0;
  std::optional<Packet::State> state;
  HostGate hostProbes{HOST_PROBE_NS, HOST_STALE_NS};
  // By a halt, a hold, a stale host or a closed link.
  Halts halts;

  explicit Planner(Stream &stream)
      : s(stream), headLead(stream.options_.leadUs, MAX_LEAD_US),
        delivery{stream.link_, stream.host_, stream.inbox_}, reserve(stream.options_.reserveUs),
        joiner(*stream.journal_, stream.clock_),
        triggers(*this, stream.options_.leadUs) {
    for (int e = 0; e < 2; e++)
      lanes[e].lane = std::make_unique<Lane>(config(e));
    rebuildTour();
  }

  // ---- configuration -----------------------------------------------------

  bool repeatLaps = s.options_.repeatLaps;
  uint32_t lapsMost() const { return repeatLaps ? Protocol::Limits::LANE_SEGMENTS : 0; }

  LaneConfig config(int e) const {
    LaneConfig c = laneConfig(calibration, profile, e, jumps.quality, !touring);
    c.lap_segments = lapsMost();
    return c;
  }

  void rebuildTour();
  void setReadout(const PerCamera &us);
  // Mirror behind command on a constant-velocity path, per d axis.
  Vec2 lagOf(int e) const { return lanes[e].lane->lag(); }
  uint32_t commandLead() const { return leadOf(calibration, profile); }

  // A window's command span: from one command lead before it opens to its
  // close, through which the command holds.
  Window commandWindow(uint64_t open, uint32_t pulse) const {
    return {open - std::min<uint64_t>(open, commandLead()), open + pulse};
  }

  // Mirror time from which a command written from command time t changes
  // the reported mirror: t plus this; t itself where the mirror reported is
  // a plant's response to the command.
  uint64_t mirrorLead(int e) const;
  // The reported mirror is a plant's response to the command: the record's
  // on a compensated lane, the nominal one on an uncompensated lane.
  bool forwarded(int e) const;
  // The command written for time t, the lane's rest before any.
  Vec2 writtenAt(int e, double t) const;
  // Readies `next` for each lane about to recalibrate.
  void warmRecalibrated();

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
  uint32_t depth(int e) const;
  // Work from `start` that the queues were drawn past is no stall, unless
  // it took longer than `costUs`.
  void drawnPast(int64_t start, double costUs);
  double reserveUs() const { return reserve.us(hostNow()); }

  Depth depthOf(int e) const { return {depth(e), s.options_.leadUs + uint64_t(reserveUs())}; }
  uint64_t lowWaterUs(int e) const { return depthOf(e).lowWaterUs(); }
  uint64_t fillUs(int e) const { return depthOf(e).fillUs(); }

  bool active(int e) const {
    return touring || lanes[e].program.kind != Program::Kind::Idle;
  }

  // The plan ends at rest past everything the controller holds: a brake
  // may pass through zero velocity at a segment boundary before it settles,
  // and a splice must still replace what was sent.
  bool resting(int e) const;
  // Whether lane `e` draws on from its tail: not from behind the lead,
  // where only a replan's splice may start it again, nor resting idle or
  // faulted.
  bool drawsOn(int e, double n) const;
  // Whether a lane asked for a splice plays out what it was sent within the
  // lead: too late to follow its last segment, too soon to start from where
  // it stands. A Stop does not wait for that.
  bool aboutToStand(double n) const;
  Target targetOf(const Aim &aim) const;
  uint64_t updateOf(const Aim &aim) const;

  Track track(uint32_t id, const TrackEntry &entry) const {
    return trackFrom(id, entry.input, s.clock_, commandLead());
  }

  uint64_t anchorUs(int64_t hostNs) const {
    return anchorFrom(hostNs, s.clock_, commandLead());
  }
  // The same for a scan, whose phase the controller's clock keeps: while any
  // eye scans, host times are converted by the pair of times the first scan
  // was anchored at (Stream::scanTimes_), so an edit moves the phase by what
  // it says and by no drift of the clocks since.
  uint64_t scanAnchorUs(int64_t hostNs) const;

  // What `lane` draws of a program: the program keeps the target asked for, so
  // a lane given another range takes it to that one's edge.
  Reference referenceOf(const Program &p, const Lane &lane) const;

  // ---- inputs ------------------------------------------------------------
  void endTour(uint8_t keep);
  void setPrograms(uint8_t eyes, const Program (&programs)[2]);
  // The lanes fly the old calibration while the shapes they draw are found
  // under the new one, off this thread.
  void setCalibration(CalibrationInput c);
  void foundShapes();
  void calibrate(CalibrationInput c);

  // Whether what a call or a recalibration found holds: it may have been
  // found for a calibration the lanes are about to take.
  template <class T> bool holds(const T &found) const {
    return found.generation >= calibration.generation && found.profile == profile;
  }

  // Work expected to take `costUs` holds the planner: the queues are drawn
  // to their depth, and past that work and a stall's reserve, first.
  // Whether they could be.
  bool drawPast(double costUs);
  void setProfile(Profile p);
  static void retrack(LaneCtl &l, const Track &measured);
  // Whether the lanes take a sample of track `id`, its coast shortened.
  Trial takes(uint32_t id, Track &measured) const;
  // Whether every lane following track `id` reaches the sample's position.
  bool reaches(uint32_t id, const Track &measured) const;
  void setTrack(uint32_t id, TrackInput input, uint64_t update);
  // Whether a mirror moves on the track's update as it was given.
  bool flies(uint32_t id, uint64_t update, Vec2 direction) const;
  // A new program or tour may draw a shape on a track sampled before it: the
  // samples are taken again, their coast cut for the shape.
  void recoast();
  // A visit list is tried on copies of the lanes off this thread, which
  // goes on drawing the running program meanwhile; the list on trial is
  // finished, then the newest one asked for since is tried.
  void setVisits(std::vector<VisitRequest> list, bool repeatTour, Jumps tourJumps);
  void triedVisits();
  // Whether the tour flies as planned: nothing asks its lanes to plan again
  // but track samples.
  bool flying() const;
  // An edit of a repeating tour in flight goes on behind the visits planned.
  // Any other list starts at the lanes' next splice: one with more visits
  // brings in a target, new or back from a lost track, which waits for none.
  void acceptVisits(std::vector<VisitRequest> list, bool repeatTour, Jumps tourJumps);
  void newTour();

  // ---- what the trigger schedule asks ------------------------------------
  double nowUs() const override { return now(); }
  int64_t hostNs() const override { return hostNow(); }
  bool halting() const override { return haltInFlight; }
  uint32_t leadUs() const override { return headLead.us(); }
  uint32_t commandLeadUs() const override { return commandLead(); }
  uint64_t plannedUs() const override { return std::max({fillUs(0), fillUs(1)}); }
  uint64_t firstOpenUs(const ExposeRequest &r) override;
  // Motion already planned that breaks the window is planned again.
  void keepStill(const Trigger &t) override;
  void stamp(Trigger &t) const override;
  void send(uint32_t firstId, const std::vector<Trigger> &chunk, bool resent) override {
    delivery.triggers(firstId, chunk, resent);
    count(&Metrics::triggerPackets);
  }
  void report(FaultRecord rec) override;
  // Whether every lane of `cameras` has landed `settleUs` before the window
  // opens and stays on that piece through it; nullopt while a lane's plan
  // does not reach its opening yet. A tour plans further moves behind its
  // tail: its plan reaches the close. `through` asks only for lanes that fly.
  std::optional<bool> onPath(uint8_t cameras, uint64_t open, uint32_t pulse, uint32_t settleUs,
                             bool through) override;
  void scheduleRepeats(double n);
  // Whether motion already planned breaks a new exposure window: a tracked
  // aim may take a sample up inside it, and on an ideal plant the planned
  // segments may stray from the path by more than the exposed tolerance.
  bool violates(int e, const Window &w);
  void halt();
  // A stop of the planner's own, told as fault `kind`: nothing asked before
  // the host has seen it moves an eye (Stream::stopSeen).
  void stopBoth(const char *kind, const std::string &why);
  // A tour moves both lanes together, so halting one ends it.
  void haltLane(int e);
  void hold(uint8_t eyes);

  // ---- controller events -------------------------------------------------
  // Ends the sent path with the brake the controller ran from `t0`, landing
  // on `rest` from its ACK or STATE, and the intended mirror path with it.
  void endWithBrake(int e, uint64_t t0, Point16 rest, bool hold);
  void sendHalt();
  void onHalt(const Controller::Result<Packet::HaltAck> &r, int64_t sent, int64_t received);
  void markResync(int e, const std::string &why);
  // `asked`: when the STATE was requested, or received for a push. A STATE
  // asked for before the latest relayed grant does not override it.
  void onState(const Packet::State &st, int64_t asked, int64_t received, bool pushed);
  // A STATE tells which packets with a lost reply the controller holds.
  void reconcile(int e, const Packet::LaneStatus &st);
  // A head sent from `fromUs` on that the controller did not queue: the lane
  // goes back before its splice, to plan it again.
  void takeBack(int e, uint64_t fromUs);
  // Asks for a STATE now and then, or soon while one is wanted.
  void pollState(int64_t host);
  // Whether the clock pair is tight enough to time a trigger. While it is not,
  // STATE is asked for without a pause; what waits for longer than
  // CLOCK_WAIT_NS is named, and single exposures are given up.
  bool clockTight(int64_t host);
  void settled();
  void settle(bool still);
  void expose(const ExposeRequest &request, uint64_t requestId);
  void cancelExposure(uint64_t requestId);
  // Single exposures end as Cancelled records; `all` drops the repeating ones too.
  void giveUpWaiting(bool all);
  void onStateReply(const std::optional<Packet::State> &st, int64_t asked, int64_t received);
  void onSegments(int e, const SegmentPacket &out, const Controller::Result<Packet::SegmentsAck> &r,
                  int64_t sent, int64_t received);
  void onTriggers(uint32_t firstId, const std::vector<Trigger> &chunk, bool resent,
                  const Controller::Result<Packet::TriggersAck> &r, int64_t sent, int64_t received);
  void onFault(const Packet::Fault &f, int64_t received);
  // A live lane has run dry when, by its plan, the mirror would have moved at
  // least one DAC step since its queue's end. The controller stays silent
  // where the end's motion rounds to none.
  void reportSilentStops(double n);

  // ---- planning ----------------------------------------------------------

  Replan asked() const { return std::max(lanes[0].asked, lanes[1].asked); }

  bool anyInFlight() const {
    return lanes[0].queue.inFlight() || lanes[1].queue.inFlight();
  }

  bool anyHead() const {
    return lanes[0].queue.headInFlight() || lanes[1].queue.headInFlight();
  }

  // A tour replans on what its heads would leave: never while a head it
  // would follow is still unsent, or a refusal of that head would restore
  // a lane that already holds it.
  bool tourHeadQueued() const {
    return touring && (lanes[0].queue.headWaiting() || lanes[1].queue.headWaiting());
  }

  void service();
  void timeDue();
  void startTiming(LaneCtl &l, const Reference &ref);
  void restart(int64_t host);
  // What the lane draws of the program, found here only when the input did
  // not bring it for the current calibration and profile.
  Reference prepare(int e, Fault &f) const;
  Reference preparedOf(const Program &program, const Lane &lane, Fault &f) const;

  // ---- trials ------------------------------------------------------------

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

  void refuse(const Trial &t);
  // Each program from where the next replan would splice it, through its
  // landing and one period.
  Trial tryPrograms(uint8_t eyes, const Program (&programs)[2]) const;
  // Whether lane `e` aims at track `id`, now or in the tour.
  bool follows(int e, uint32_t id) const;
  // The shapes lane `e` draws on track `id`, as drawn, with the index of
  // the visit drawing each: its tour's visits, or its program (-1).
  std::vector<std::pair<Shape, int32_t>> shapesOn(int e, uint32_t id, const Lane &lane) const;
  // Each reference aiming at the measured track, from the measurement on.
  Trial tryTrack(const Track &measured) const;
  // The tour from where the next replan would splice it, until every visit
  // has been planned once.
  static Trial tryVisits(Lane &left, Lane &right, double n, uint32_t lead,
                         const std::vector<Visit> &visits, bool repeatTour, Jumps jumps);
  // The first visit not finished before `from`.
  static uint32_t offendingVisit(const Tour &tour, const std::vector<Visit> &visits,
                                 uint64_t from);
  // False when the lane refused its requested program and went back to the
  // snapshot taken before the splice.
  bool apply(int e, uint64_t at);
  // Puts back the tour a refused replacement would have ended: both lanes
  // as before the splice, its triggers, and a restart on the next replan.
  void resumeTour(TriggerSchedule::Plan plan);
  // The lane as its snapshot left it before the splice; a recalibration
  // taken since is unwritten and taken again on the next replan.
  void restore(int e);
  // Withdraws lane `e`'s visits planned on the path its restore dropped; one
  // the controller may fire already flies off the lane's plan.
  void dropPlanned(int e);
  // The old lane brakes at `at` and rests at least `bridgeUs` on: the queue
  // outlasts the next replan's splice.
  void recalibrate(int e, uint64_t at, uint64_t bridgeUs);
  std::vector<Visit> rotatedVisits() const { return visitsOf(visitTable, rotation, repeat); }
  // What eye `e` draws of visit `v`: as the call found it, or found again
  // here, once, after a recalibration.
  VisitRequest::Drawn drawnOf(const VisitRequest &v, int e) const;
  static VisitRequest::Drawn drawnBy(const Lane &lane, Reference ref, const VisitRequest &v,
                                     uint32_t lead, uint64_t generation, Profile profile);
  Reference referenceOf(const VisitRequest &v) const;
  std::vector<Visit> visitsOf(const std::vector<VisitRequest> &table, size_t from,
                              bool repeatTour) const;
  // Each lane's pending track samples from its splice on, in its planned
  // pieces and, touring, in the visits the tour plans next.
  void bindTracks(const bool (&affected)[2], const uint64_t (&at)[2]);
  void restartTour(uint64_t at);
  // Whether a plan took so long that its heads would reach the controller
  // after they start: it is planned again from the lanes as they were,
  // with a longer lead, without the controller refusing it.
  bool missedHead(const bool (&affected)[2], const uint64_t (&at)[2]) const;
  // A tour whose plans land behind playback at the longest lead, or whose
  // services lag past the deepest reserve through repeated underruns, would
  // only underrun and restart: it stops, named.
  void cannotMeetLead(double costUs);
  void starvedTour(int64_t host);
  // A head that comes too late, by the plan's own clock or the controller's
  // refusal, is planned again under twice the lead.
  void doubleLead();
  // Whether the pending replan only binds track samples into the tour.
  bool binds() const;
  void replan();
  // Fits up to the buffer depth and queues it behind the head, so inputs
  // faster than a top-up never leave a lane on the head horizon alone. Each
  // doubling of the horizon is sent before the next is fitted: a deep
  // refill of dense segments never holds back the motion behind the head.
  void refill(double n);
  // Whether every lane drawing on is queued `us` ahead.
  bool holding(double us) const;
  void extend(double n, std::optional<uint64_t> until = {}, uint64_t ahead = UINT64_MAX);
  // Reports a planner fault on lane `e` (-1: both, touring) and holds the
  // lane until its retry.
  void planFailed(int e, Fault f);
  void retryFaulted(int64_t host);
  static void clearFault(LaneCtl &l);
  // Whether it sent the queues on. Repeating triggers go on with the motion
  // they fire on.
  bool keepFed();
  // Whether it refilled the queues.
  bool topUp();
  // What the controller queued from `from` on in place of what was written
  // there and refused.
  void unwrite(int e, uint64_t from);
  // `r` in place of what was queued from its start.
  void write(LaneCtl &l, const Replacement &r);
  void enqueue(int e, Replacement r, bool head);
  void flush();
  void sampleDepth(double n);

  // ---- triggers ----------------------------------------------------------
  void planExposure(const Exposure &x);

  // ---- exposure records --------------------------------------------------
  void onExposure(const Packet::Exposure &x);
  void publish(const Trigger &t, const Packet::Exposure &x, ExposureJoiner::Source source) override;
  void publishEvents(const ExposureRecord &rec);

  // ---- faults, host gate, metrics ----------------------------------------
  void fault(const std::string &kind, int lane, const std::string &detail,
             int32_t value = 0, uint32_t seq = 0, int32_t index = -1,
             std::optional<uint64_t> kept = std::nullopt);
  void publish(const FaultRecord &rec);
  void count(uint64_t Metrics::*field) { metricsAdd(field, 1); }
  void metricsAdd(uint64_t Metrics::*field, uint64_t n);
  void hostGate(int64_t nowNs);
};

} // namespace Motion
