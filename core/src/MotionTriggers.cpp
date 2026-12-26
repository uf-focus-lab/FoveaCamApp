// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include "MotionTriggers.h"

#include <algorithm>
#include <cmath>
#include <iterator>

#include <Protocol/Limits.h>
#include <Protocol/Names.h>

#include "utils/debug.h"

namespace Motion {

namespace L = Protocol::Limits;
using Controller::Failure;
using Protocol::Status;

namespace {

// A trigger the controller took reports its record within its strobe
// deadline; one silent this long past it lost its record on the wire.
constexpr uint64_t RECORD_WAIT_US = 1'000'000;
// A replaced request keeps its triggers opening this soon past the freeze:
// a chunk still in flight could hold back their withdrawal, or the triggers
// that take their place.
constexpr uint32_t HANDOVER_US = 20'000;
// How far a trigger's open may lie past its window's: triggers sharing an
// open move on by 1 µs each.
constexpr uint64_t OPEN_NUDGE_US = 8;
// Past its open by this, a trigger is no longer waiting to fire.
constexpr double OPENED_US = 500;
// Spacing a camera with no readout is assumed to frame at: a trigger opening
// sooner after the camera's previous close is unpaced.
constexpr uint64_t UNPACED_US = 10'000;
// How far ahead the triggers of a repeating exposure are scheduled, at least;
// further where its motion is planned deeper.
constexpr uint64_t REPEAT_HORIZON_US = 100'000;
// What the repeating requests together queue ahead: the rest of the
// controller's queue takes tours and single windows.
constexpr uint64_t REPEATS_AHEAD = Protocol::Limits::TRIGGER_QUEUE * 3 / 4;
constexpr int64_t LATE_REPORT_NS = 250'000'000;

bool isVisit(const Trigger &t) { return t.origin == ExposureRecord::Origin::Visit; }

template <class Triggers> bool holds(const Triggers &triggers, uint64_t key) {
  return std::any_of(triggers.begin(), triggers.end(), [&](const Trigger &t) { return t.key == key; });
}

FaultRecord refused(const std::string &detail, Status status, uint32_t firstId) {
  FaultRecord rec;
  rec.kind = "triggers";
  rec.detail = detail;
  rec.value = int32_t(status);
  rec.seq = firstId;
  return rec;
}

} // namespace

std::string refusal(const Controller::Response &r) {
  if (r.failure == Failure::Rejected)
    return Protocol::Names::status(r.status) + (r.reason.empty() ? "" : ": " + r.reason);
  return r.reason.empty() ? "request failed" : r.reason;
}

// ---- what is planned ----------------------------------------------------------

void TriggerSchedule::visit(Trigger t, const uint32_t (&pulseUs)[CAMERAS]) {
  if (t.skipped) {
    t.key = nextKey_++;
    skips_.push_back(std::move(t));
    return;
  }
  // The longest pulse first: open times strictly increase on the controller.
  uint8_t left = t.cameras;
  while (left) {
    uint32_t pulse = 0;
    for (unsigned c = 0; c < CAMERAS; c++)
      if (left & (1u << c))
        pulse = std::max(pulse, pulseUs[c]);
    uint8_t group = 0;
    for (unsigned c = 0; c < CAMERAS; c++)
      if ((left & (1u << c)) && pulseUs[c] == pulse)
        group |= uint8_t(1u << c);
    left &= uint8_t(~group);
    if (!pulse)
      continue;
    Trigger g = t;
    g.key = nextKey_++;
    g.cameras = group;
    g.pulseUs = pulse;
    insert(std::move(g));
  }
}

void TriggerSchedule::expose(const ExposeRequest &r, uint64_t requestId) {
  if (r.everyUs) {
    Repeat repeat{r};
    // The lanes were on their path for another such request already.
    repeat.started = r.throughTransfers &&
                     std::any_of(repeats_.begin(), repeats_.end(), [&](const auto &other) {
                       return other.second.started && other.second.request.cameras == r.cameras;
                     });
    for (const uint64_t replaced : r.replaces)
      cancel(replaced, HANDOVER_US);
    // Triggers kept from replaced requests still fire.
    for (const Trigger &t : plan_)
      if ((t.cameras & r.cameras) && !repeats_.count(t.requestId))
        repeat.fromUs = std::max(repeat.fromUs, t.openUs + t.pulseUs + readoutOf(t.cameras & r.cameras));
    repeats_[requestId] = std::move(repeat);
    return;
  }
  Trigger t = triggerOf(r, requestId);
  t.openUs = host_.firstOpenUs(r);
  schedule(std::move(t));
}

void TriggerSchedule::refuse(const ExposeRequest &r, uint64_t requestId) {
  fail(triggerOf(r, requestId), Status::Cancelled);
}

Trigger TriggerSchedule::triggerOf(const ExposeRequest &r, uint64_t requestId) {
  Trigger t;
  t.key = nextKey_++;
  t.cameras = r.cameras;
  t.pulseUs = r.pulseUs;
  t.requestId = requestId;
  t.slot = r.slot;
  t.program = r.program;
  return t;
}

bool TriggerSchedule::schedule(Trigger t) {
  host_.stamp(t);
  for (const Trigger &other : plan_)
    if ((other.cameras & t.cameras) &&
        t.openUs < other.openUs + other.pulseUs + readoutOf(other.cameras & t.cameras) &&
        other.openUs < t.openUs + t.pulseUs + readoutOf(other.cameras & t.cameras)) {
      fail(t, Status::Overlap);
      return false;
    }
  if (t.openUs < uint64_t(host_.nowUs()) + queueLeadUs_) {
    fail(t, Status::Late);
    return false;
  }
  host_.keepStill(t);
  insert(std::move(t));
  return true;
}

void TriggerSchedule::insert(Trigger t) {
  pace(t);
  auto it = std::upper_bound(plan_.begin(), plan_.end(), t.openUs,
                             [](uint64_t open, const Trigger &x) { return open < x.openUs; });
  if (it != plan_.begin() && std::prev(it)->openUs >= t.openUs)
    t.openUs = std::prev(it)->openUs + 1;
  it = plan_.insert(it, std::move(t));
  for (++it; it != plan_.end() && it->openUs <= std::prev(it)->openUs; ++it)
    it->openUs = std::prev(it)->openUs + 1;
}

void TriggerSchedule::pace(Trigger &t) {
  for (unsigned c = 0; c < CAMERAS; c++) {
    if (!(t.cameras & (1u << c)) || readout_[c])
      continue;
    if (lastClose_[c] && t.openUs >= lastClose_[c] && t.openUs < lastClose_[c] + UNPACED_US)
      t.unpaced = true;
    lastClose_[c] = std::max(lastClose_[c], t.openUs + t.pulseUs);
  }
}

uint64_t TriggerSchedule::readoutOf(uint8_t cameras) const {
  uint64_t us = 0;
  for (unsigned c = 0; c < CAMERAS; c++)
    if (cameras & (1u << c))
      us = std::max(us, readout_[c]);
  return us;
}

void TriggerSchedule::scheduleRepeats(double nowUs) {
  // As far as the motion they fire on is planned: a stall that motion
  // outlasts drops no slot.
  const uint64_t horizon = std::max(REPEAT_HORIZON_US, host_.plannedUs());
  // Each request takes an even share of what they together may queue.
  const uint64_t ahead = std::max<uint64_t>(1, REPEATS_AHEAD / std::max<size_t>(1, repeats_.size()));
  horizonUs_ = 0;
  uint64_t missed = 0;
  for (auto it = repeats_.begin(); it != repeats_.end();) {
    const uint64_t id = it->first;
    Repeat &r = it->second;
    const ExposeRequest &q = r.request;
    if (!r.anchorUs)
      r.anchorUs = host_.firstOpenUs(q) + (q.atNs ? 0 : TRIGGER_FREEZE_US);
    const uint64_t reach = std::min(horizon, ahead * q.everyUs);
    horizonUs_ = horizonUs_ ? std::min(horizonUs_, reach) : reach;
    while (!q.count || r.issued < q.count) {
      const uint64_t open = r.anchorUs + uint64_t(r.nextSlot) * q.everyUs;
      if (double(open) >= nowUs + reach)
        break;
      if (double(open) < host_.nowUs() + queueLeadUs_ || open < r.fromUs) {
        missed += r.issued && open >= std::max(r.fromUs, r.reachedUs);
        r.nextSlot++;
        continue;
      }
      if (!q.always) {
        const std::optional<bool> ok =
            host_.onPath(q.cameras, open, q.pulseUs, q.afterSettleUs, r.started);
        if (!ok)
          break;
        r.started = *ok && q.throughTransfers;
        if (!*ok) {
          r.nextSlot++;
          continue;
        }
      }
      Trigger t;
      t.key = nextKey_++;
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
    r.reachedUs = std::max(r.reachedUs, uint64_t(std::max(0.0, nowUs)) + reach);
    const bool pending = std::any_of(plan_.begin(), plan_.end(),
                                     [&](const Trigger &t) { return t.requestId == id; });
    it = q.count && r.issued >= q.count && !pending ? repeats_.erase(it) : std::next(it);
  }
  if (!missed)
    return;
  missed_ += missed;
  FaultRecord rec;
  rec.kind = "windowsMissed";
  rec.detail = "windows opened before they were queued";
  rec.count = uint16_t(std::min<uint64_t>(missed, UINT16_MAX));
  host_.report(std::move(rec));
}

void TriggerSchedule::pruneOffPath() {
  const double cut = host_.nowUs() + host_.leadUs() + TRIGGER_FREEZE_US;
  for (auto it = plan_.begin(); it != plan_.end();) {
    if (!it->onPath || double(it->openUs) < cut ||
        host_.onPath(it->cameras, it->openUs, it->pulseUs, it->settleUs, it->through).value_or(true)) {
      ++it;
      continue;
    }
    if (auto r = repeats_.find(it->requestId); r != repeats_.end() && r->second.issued)
      r->second.issued--;
    it = plan_.erase(it);
  }
}

template <class Match>
void TriggerSchedule::dropMatching(Match match, bool report, uint32_t keptUs) {
  const double cut = host_.nowUs() + host_.leadUs() + TRIGGER_FREEZE_US + keptUs;
  for (auto it = plan_.begin(); it != plan_.end();) {
    if (double(it->openUs) < cut || !match(*it)) {
      ++it;
      continue;
    }
    if (report)
      fail(*it, Status::Cancelled);
    it = plan_.erase(it);
  }
}

void TriggerSchedule::cancel(uint64_t requestId, uint32_t keptUs) {
  repeats_.erase(requestId);
  dropMatching([&](const Trigger &t) { return t.requestId == requestId; }, false, keptUs);
}

void TriggerSchedule::cancelCamera(uint8_t camera) {
  std::erase_if(repeats_, [&](const auto &r) { return (r.second.request.cameras & camera) != 0; });
  dropMatching([&](const Trigger &t) { return (t.cameras & camera) != 0; }, true, 0);
}

void TriggerSchedule::drop() {
  skips_.clear();
  repeats_.clear();
}

template <class Match>
std::vector<TriggerSchedule::Span> TriggerSchedule::withdraw(uint64_t fromUs, Match match) {
  // The sync that withdraws a queued trigger lands up to a lead later.
  const uint64_t frozen = fromUs + host_.leadUs() + TRIGGER_FREEZE_US;
  std::vector<Span> fired;
  for (std::vector<Trigger> *list : {&plan_, &skips_})
    std::erase_if(*list, [&](const Trigger &t) {
      if (!isVisit(t) || !match(t))
        return false;
      if (t.openUs >= frozen || !holds(queue_, t.key))
        return true;
      fired.push_back({t.openUs, t.openUs + t.pulseUs});
      return false;
    });
  return fired;
}

std::optional<size_t> TriggerSchedule::replanned(uint64_t atUs, uint64_t generation) {
  reportLate();
  replacements_++;
  withdraw(atUs, [cut = atUs + host_.commandLeadUs()](const Trigger &t) { return t.openUs >= cut; });
  std::optional<size_t> last;
  uint64_t lastOpen = 0;
  for (const std::vector<Trigger> *list : {&plan_, &skips_})
    for (const Trigger &t : *list)
      if (isVisit(t) && t.visitGen == generation && (!last || t.openUs >= lastOpen)) {
        last = t.visitIndex;
        lastOpen = t.openUs;
      }
  return last;
}

void TriggerSchedule::withdrawVisits(uint8_t cameras, uint64_t nowUs) {
  withdraw(nowUs, [=](const Trigger &t) { return (t.cameras & cameras) && t.openUs >= nowUs; });
}

std::vector<TriggerSchedule::Span> TriggerSchedule::takeBack(uint8_t cameras, uint64_t key) {
  return withdraw(uint64_t(std::max(0.0, host_.nowUs())),
                  [=](const Trigger &t) { return (t.cameras & cameras) && t.key >= key; });
}

uint64_t TriggerSchedule::visitsCloseUs(uint8_t cameras, uint64_t fromUs) const {
  uint64_t close = 0;
  for (const Trigger &t : plan_)
    if (isVisit(t) && (t.cameras & cameras) && t.openUs >= fromUs)
      close = std::max(close, t.openUs + t.pulseUs);
  return close;
}

void TriggerSchedule::restore(Plan plan) {
  plan_ = std::move(plan.triggers);
  skips_ = std::move(plan.skips);
}

// ---- the controller's queue ---------------------------------------------------

void TriggerSchedule::sync() {
  if (sending_ || host_.halting())
    return;
  const double cut = host_.nowUs() + host_.leadUs() + TRIGGER_FREEZE_US;
  size_t frozen = 0;
  while (frozen < queue_.size() && double(queue_[frozen].openUs) < cut)
    frozen++;
  std::vector<const Trigger *> desired;
  for (size_t i = 0; i < frozen; i++)
    desired.push_back(&queue_[i]);
  const uint64_t floor = frozen ? queue_[frozen - 1].openUs : 0;
  const auto inside = [&](const Trigger &t, const Trigger &q, uint64_t slack) {
    const uint8_t shared = q.cameras & t.cameras;
    return shared && t.openUs + slack < q.openUs + q.pulseUs + readoutOf(shared);
  };
  // A frozen trigger the plan withdrew fires all the same: one planned
  // inside it or its readout, or inside one that opened, on a shared camera
  // comes too late.
  const auto blocked = [&](const Trigger &t) {
    for (size_t i = 0; i < frozen; i++)
      if (inside(t, queue_[i], 0) && !holds(plan_, queue_[i].key))
        return true;
    return std::any_of(opened_.begin(), opened_.end(),
                       [&](const auto &o) { return inside(t, o.second, OPEN_NUDGE_US); });
  };
  std::vector<uint64_t> late, passed;
  for (const Trigger &t : plan_) {
    const auto same = [&](const Trigger &q) { return q.key == t.key; };
    if (std::any_of(queue_.begin(), queue_.begin() + long(frozen), same) || hasOpened(t.key))
      continue;
    if ((frozen && t.openUs <= floor) || blocked(t))
      (passOver(t) ? passed : late).push_back(t.key);
    else
      desired.push_back(&t);
  }
  size_t i = frozen;
  while (i < desired.size() && i < queue_.size() && desired[i]->key == queue_[i].key)
    i++;
  if (i < desired.size() || i < queue_.size()) {
    std::vector<Trigger> chunk;
    for (size_t k = i; k < desired.size() && chunk.size() < L::TRIGGERS_PER_PACKET; k++)
      chunk.push_back(*desired[k]);
    send(queueBase_ + uint32_t(i), std::move(chunk));
  }
  for (uint64_t key : late)
    failPlanned(key, Status::Late);
  std::erase_if(plan_, [&](const Trigger &t) {
    return std::find(passed.begin(), passed.end(), t.key) != passed.end();
  });
}

void TriggerSchedule::send(uint32_t firstId, std::vector<Trigger> chunk, bool resent) {
  for (const Trigger &t : chunk)
    if (const auto r = repeats_.find(t.requestId); r != repeats_.end())
      r->second.sent = true;
  sending_ = true;
  chunkFirst_ = firstId;
  chunk_ = std::move(chunk);
  host_.send(firstId, chunk_, resent);
}

void TriggerSchedule::queueFrom(uint32_t firstId, const std::vector<Trigger> &chunk) {
  queue_.resize(std::min<size_t>(queue_.size(), firstId - queueBase_));
  queue_.insert(queue_.end(), chunk.begin(), chunk.end());
}

// A lost reply leaves the chunk perhaps queued: it counts as queued and goes
// again under the same IDs, which replaces it, once and only while it opens
// past the freeze; otherwise the triggers behind it go on at once, and a chunk
// the controller never took shows as a Gap there. A resent chunk the
// controller refuses as already fired was queued the first time.
void TriggerSchedule::replied(uint32_t firstId, const std::vector<Trigger> &chunk,
                              const Controller::Response &r, uint32_t tailId, bool resent) {
  sending_ = false;
  if (r.failure == Failure::Lost && !host_.halting()) {
    if (firstId >= queueBase_)
      queueFrom(firstId, chunk);
    const bool ahead = chunk.empty() || double(chunk.front().openUs) >=
                                            host_.nowUs() + host_.leadUs() + TRIGGER_FREEZE_US;
    if (!resent && ahead)
      send(firstId, chunk, true);
    return;
  }
  if (resent && r.failure == Failure::Rejected && r.status == Status::Late)
    return;
  if (r.ok())
    return queued(firstId, chunk, tailId);
  const Status status = r.failure == Failure::Rejected ? r.status : Status::Cancelled;
  // A chunk refused as already fired left the controller's queue as it was:
  // its triggers stay planned, sent again by the next sync while still past
  // the freeze.
  if (status != Status::Late)
    for (const Trigger &t : chunk)
      failPlanned(t.key, status);
  if (status == Status::Late && firstId >= queueBase_)
    refusedLate(refusal(r), firstId);
  else if (status == Status::Gap)
    host_.report(refused(refusal(r), status, firstId));
  // The controller's queue ends before what the schedule holds of it (a lost
  // chunk counted as queued): truncating it all from ID 0 gives its next
  // trigger.
  if (status == Status::Gap && !host_.halting()) {
    relearning_ = true;
    send(0, {});
  }
}

void TriggerSchedule::queued(uint32_t firstId, const std::vector<Trigger> &chunk, uint32_t tailId) {
  if (chunk.empty() && relearning_) {
    // Everything from the controller's next trigger on is gone: what fired
    // before it is reported later, the rest is sent again.
    relearning_ = false;
    for (size_t i = 0; i < queue_.size(); i++)
      if (queueBase_ + uint32_t(i) < tailId)
        opened(queueBase_ + uint32_t(i), queue_[i]);
    queue_.clear();
    restartIds(tailId);
    return;
  }
  if (firstId < queueBase_)
    return;
  // Triggers that fired before a truncation arrived stay queued.
  queueFrom(chunk.empty() ? std::max(firstId, tailId) : firstId, chunk);
  if (!chunk.empty() && tailId >= queue_.size())
    queueBase_ = tailId - uint32_t(queue_.size());
}

void TriggerSchedule::opened(uint32_t id, Trigger t) {
  t.recorded = recordedEarly_.erase(id) > 0;
  opened_[id] = std::move(t);
}

void TriggerSchedule::restartIds(uint32_t tailId) {
  const auto unfired = opened_.lower_bound(tailId);
  for (auto it = unfired; it != opened_.end(); ++it)
    if (!it->second.recorded)
      fail(it->second, Status::Cancelled);
  opened_.erase(unfired, opened_.end());
  recordedEarly_.erase(recordedEarly_.lower_bound(tailId), recordedEarly_.end());
  queueBase_ = tailId;
}

bool TriggerSchedule::hasOpened(uint64_t key) const {
  return std::any_of(opened_.begin(), opened_.end(), [&](const auto &o) { return o.second.key == key; });
}

bool TriggerSchedule::passOver(const Trigger &t) {
  const auto r = repeats_.find(t.requestId);
  if (r == repeats_.end() || r->second.sent)
    return false;
  if (r->second.issued)
    r->second.issued--;
  return true;
}

void TriggerSchedule::retire(double nowUs) {
  // Not where the chunk in flight may have replaced the queue, nor a trigger
  // it carries: those wait for its reply.
  while (!queue_.empty() && double(queue_.front().openUs) + OPENED_US < nowUs &&
         !(sending_ && queueBase_ >= chunkFirst_)) {
    opened(queueBase_, std::move(queue_.front()));
    queue_.pop_front();
    queueBase_++;
  }
  for (auto it = plan_.begin(); it != plan_.end();) {
    if (double(it->openUs) + OPENED_US >= nowUs || (sending_ && holds(chunk_, it->key))) {
      ++it;
      continue;
    }
    if (!holds(queue_, it->key) && !hasOpened(it->key) && !passOver(*it))
      fail(*it, Status::Late);
    it = plan_.erase(it);
  }
  for (auto it = opened_.begin(); it != opened_.end();) {
    const Trigger &t = it->second;
    if (double(t.openUs + t.pulseUs + L::STROBE_MARGIN_US + RECORD_WAIT_US) >= nowUs) {
      ++it;
      continue;
    }
    if (!t.recorded) {
      WARN("Motion trigger %u: no record from the controller", unsigned(it->first));
      Packet::Exposure x{};
      x.id = it->first;
      x.cameras = t.cameras;
      x.status = uint8_t(Status::Timeout);
      host_.publish(t, x, ExposureJoiner::Source::Silent);
    }
    it = opened_.erase(it);
  }
  recordedEarly_.erase(recordedEarly_.begin(), recordedEarly_.lower_bound(queueBase_));
}

void TriggerSchedule::halted(uint32_t tailId) {
  for (const Trigger &t : plan_)
    if (!holds(queue_, t.key))
      fail(t, Status::Cancelled);
  for (size_t i = 0; i < queue_.size(); i++)
    opened(queueBase_ + uint32_t(i), queue_[i]);
  plan_.clear();
  queue_.clear();
  restartIds(tailId);
}

std::optional<Trigger> TriggerSchedule::fired(uint32_t id) {
  if (auto it = opened_.find(id); it != opened_.end()) {
    Trigger t = std::move(it->second);
    opened_.erase(it);
    if (t.recorded)
      return std::nullopt;
    return t;
  }
  if (id >= queueBase_ && id - queueBase_ < queue_.size()) {
    recordedEarly_.insert(id);
    return queue_[id - queueBase_];
  }
  // It fired before the reply that queues it came back.
  if (sending_ && id >= chunkFirst_ && id - chunkFirst_ < chunk_.size()) {
    recordedEarly_.insert(id);
    return chunk_[id - chunkFirst_];
  }
  return std::nullopt;
}

// ---- what is told of them -----------------------------------------------------

void TriggerSchedule::fail(const Trigger &t, Status status) {
  Packet::Exposure x{};
  x.cameras = t.cameras;
  x.status = uint8_t(status);
  host_.publish(t, x, ExposureJoiner::Source::Host);
}

void TriggerSchedule::failPlanned(uint64_t key, Status status) {
  const auto it = std::find_if(plan_.begin(), plan_.end(), [&](const Trigger &t) { return t.key == key; });
  if (it == plan_.end())
    return;
  fail(*it, status);
  plan_.erase(it);
}

void TriggerSchedule::reportSkips(double nowUs) {
  for (auto it = skips_.begin(); it != skips_.end();) {
    if (double(it->openUs) >= nowUs + host_.leadUs()) {
      ++it;
      continue;
    }
    fail(*it, Status::Cancelled);
    it = skips_.erase(it);
  }
}

void TriggerSchedule::refusedLate(const std::string &detail, uint32_t firstId) {
  if (late_.count && late_.replacement != replacements_)
    reportLate();
  if (!late_.count)
    late_ = {replacements_, 0, firstId, detail, host_.hostNs()};
  late_.count = uint16_t(std::min<uint32_t>(late_.count + 1u, UINT16_MAX));
}

void TriggerSchedule::reportLateOnes(int64_t hostNs) {
  if (hostNs - late_.sinceNs > LATE_REPORT_NS)
    reportLate();
}

void TriggerSchedule::reportLate() {
  if (!late_.count)
    return;
  FaultRecord rec = refused(late_.detail, Status::Late, late_.firstId);
  rec.count = late_.count;
  host_.report(std::move(rec));
  late_.count = 0;
}

} // namespace Motion
