// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <cstdint>
#include <deque>
#include <map>
#include <optional>
#include <set>
#include <string>
#include <vector>

#include "ControllerLink.h"
#include "MotionRecords.h"

namespace Motion {

// A trigger opening within this of now, past the lead, stays as the
// controller has it.
constexpr uint32_t TRIGGER_FREEZE_US = 1000;

// Why the controller did not take a request.
std::string refusal(const Controller::Response &response);

// The exposures planned and the part of them queued on the controller: the
// queue follows the plan, except for what opens too soon to change.
// See docs/spec/orchestration/motion-stream.md#triggers
class TriggerSchedule {
public:
  // What the schedule asks of the planner.
  struct Host {
    virtual ~Host() = default;
    virtual double nowUs() const = 0;
    virtual int64_t hostNs() const = 0;
    // A brake ordered now empties the controller's queue.
    virtual bool halting() const = 0;
    // The lead of the next splice.
    virtual uint32_t leadUs() const = 0;
    virtual uint32_t commandLeadUs() const = 0;
    // How far ahead motion is planned.
    virtual uint64_t plannedUs() const = 0;
    // The first open of a request made now: its own time, or for a repeating
    // one without a time the soonest its lanes have settled.
    virtual uint64_t firstOpenUs(const ExposeRequest &request) = 0;
    // Whether the lanes of `cameras` are on their path over a window; unknown
    // until it is planned.
    virtual std::optional<bool> onPath(uint8_t cameras, uint64_t openUs, uint32_t pulseUs,
                                       uint32_t settleUs, bool through) = 0;
    // Marks `trigger` with the calibration and profile it is planned on.
    virtual void stamp(Trigger &trigger) const = 0;
    // Its lanes hold their command over the window.
    virtual void keepStill(const Trigger &trigger) = 0;
    virtual void send(uint32_t firstId, const std::vector<Trigger> &chunk, bool resent) = 0;
    virtual void publish(const Trigger &trigger, const Packet::Exposure &exposure,
                         ExposureJoiner::Source source) = 0;
    // Publishes `fault` as of now.
    virtual void report(FaultRecord fault) = 0;
  };

  // `queueLeadUs`: how far ahead a trigger is queued. It waits for no plan: a
  // lead raised for a slow one is not its own.
  TriggerSchedule(Host &host, uint32_t queueLeadUs) : host_(host), queueLeadUs_(queueLeadUs) {}

  void setReadout(const PerCamera &us) { readout_ = us; }

  // ---- what is planned

  // One trigger per pulse length of a visit's window, or its skip.
  void visit(Trigger trigger, const uint32_t (&pulseUs)[CAMERAS]);
  void expose(const ExposeRequest &request, uint64_t requestId);
  // Ends a single exposure that was never planned as Cancelled.
  void refuse(const ExposeRequest &request, uint64_t requestId);
  // `keptUs`: triggers opening this soon past the freeze stay.
  void cancel(uint64_t requestId, uint32_t keptUs = 0);
  void cancelCamera(uint8_t camera);
  // Forgets the repeating requests and the skips not reported yet.
  void drop();

  // The slots of the repeating requests, as far as their motion is planned.
  void scheduleRepeats(double nowUs);
  // Repeating triggers a new plan takes off path; their requests schedule
  // further slots in their place.
  void pruneOffPath();

  // A replan from `atUs` withdraws the visits opening on what it replaces;
  // returns the visit index of the last one kept of the list `generation`.
  std::optional<size_t> replanned(uint64_t atUs, uint64_t generation);
  // A lane off its plan from `nowUs` withdraws the visits opening since.
  void withdrawVisits(uint8_t cameras, uint64_t nowUs);
  struct Span {
    uint64_t fromUs, untilUs;
  };
  // Withdraws the visits planned since `key`; returns the windows of those
  // that fire all the same.
  std::vector<Span> takeBack(uint8_t cameras, uint64_t key);
  uint64_t nextKey() const { return nextKey_; }

  // The last close of the visits planned for `cameras` that open from `fromUs`
  // on.
  uint64_t visitsCloseUs(uint8_t cameras, uint64_t fromUs = 0) const;

  struct Plan {
    std::vector<Trigger> triggers, skips;
  };
  Plan plan() const { return {plan_, skips_}; }
  void restore(Plan plan);

  // ---- the controller's queue

  // Sends one chunk of what differs from the controller's queue.
  void sync();
  // Moves what opened off the queue, and names what never came to pass.
  void retire(double nowUs);
  void replied(uint32_t firstId, const std::vector<Trigger> &chunk, const Controller::Response &response,
               uint32_t tailId, bool resent);
  // The controller dropped its queue, up to `tailId`.
  void halted(uint32_t tailId);
  // The trigger a record is of; none when it was reported before.
  std::optional<Trigger> fired(uint32_t id);

  void reportSkips(double nowUs);
  void reportLateOnes(int64_t hostNs);

  bool sending() const { return sending_; }
  size_t queueSize() const { return queue_.size(); }
  size_t repeatCount() const { return repeats_.size(); }
  // How far ahead the windows of repeating exposures are queued, and those
  // that opened before they were: a stall outlasted the horizon.
  uint64_t horizonUs() const { return horizonUs_; }
  uint64_t windowsMissed() const { return missed_; }

private:
  // Slot k opens at anchorUs + k * everyUs.
  struct Repeat {
    ExposeRequest request;
    uint64_t anchorUs = 0;
    uint32_t nextSlot = 0;
    // Its slots up to here had their turn.
    uint64_t reachedUs = 0;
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
  // Refusals as late of one replacement, reported together.
  struct LateRefusals {
    uint64_t replacement = 0;
    uint16_t count = 0;
    uint32_t firstId = 0;
    std::string detail;
    int64_t sinceNs = 0;
  };

  uint64_t readoutOf(uint8_t cameras) const;
  Trigger triggerOf(const ExposeRequest &request, uint64_t requestId);
  void pace(Trigger &trigger);
  void insert(Trigger trigger);
  // Queues `trigger` unless it overlaps another of its cameras or opens too
  // soon, which its record says.
  bool schedule(Trigger trigger);
  // Withdraws the visits `match` picks, except those queued that open inside
  // the freeze counted from `fromUs`: they fire all the same, and their
  // windows are returned.
  template <class Match> std::vector<Span> withdraw(uint64_t fromUs, Match match);
  template <class Match> void dropMatching(Match match, bool report, uint32_t keptUs);
  // Whether `trigger` is a slot its repeating request may pass over, not
  // started yet.
  bool passOver(const Trigger &trigger);
  void opened(uint32_t id, Trigger trigger);
  // The controller's next trigger takes `tailId`: whatever held it or a later
  // ID never fires.
  void restartIds(uint32_t tailId);
  bool hasOpened(uint64_t key) const;
  // `chunk` in place of the queue from `firstId` on.
  void queueFrom(uint32_t firstId, const std::vector<Trigger> &chunk);
  // The controller took it.
  void queued(uint32_t firstId, const std::vector<Trigger> &chunk, uint32_t tailId);
  void send(uint32_t firstId, std::vector<Trigger> chunk, bool resent = false);
  void fail(const Trigger &trigger, Protocol::Status status);
  void failPlanned(uint64_t key, Protocol::Status status);
  void refusedLate(const std::string &detail, uint32_t firstId);
  void reportLate();

  Host &host_;
  const uint32_t queueLeadUs_;
  PerCamera readout_{}, lastClose_{};
  uint64_t nextKey_ = 1;

  std::vector<Trigger> plan_;
  // Skipped visits, reported once the replan can no longer change them.
  std::vector<Trigger> skips_;
  std::map<uint64_t, Repeat> repeats_;
  uint64_t horizonUs_ = 0, missed_ = 0;

  // On the controller, IDs from queueBase_.
  std::deque<Trigger> queue_;
  uint32_t queueBase_ = 0;
  // The chunk on its way and the first ID it replaces: its triggers open as
  // queued unless its reply refuses them.
  bool sending_ = false;
  uint32_t chunkFirst_ = 0;
  std::vector<Trigger> chunk_;
  std::map<uint32_t, Trigger> opened_;
  // Triggers whose record came before they left the queue.
  std::set<uint32_t> recordedEarly_;
  // A truncation from ID 0 is on its way to learn the controller's queue.
  bool relearning_ = false;

  LateRefusals late_;
  uint64_t replacements_ = 0;
};

} // namespace Motion
