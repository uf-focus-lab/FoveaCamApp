// Copyright (c) 2026 Yuxuan Zhang. MIT license.
#include <Arduino.h>
#include <algorithm>
#include <cstring>

#include "Capture.h"
#include "Dac.h"
#include "Global.h"
#include "Trajectory.h"
#include "Visit.h"

namespace Visit {
namespace {
using Packet::Command::CAM_L;
using Packet::Command::CAM_R;
using Packet::Command::TrajectoryFrame;
using Packet::Command::TrajectorySample;

struct Bank {
  Begin spec{};
  Mark markers[::Protocol::Limits::VISIT_MARKERS]{};
  uint32_t digest = DIGEST_SEED;
  uint16_t written = 0;
  uint8_t marked = 0;
  bool sealed = false, reused = false;

  uint32_t id() const { return spec.key.visit; }
  Timestamp end() const { return spec.start + spec.duration; }
  Timestamp shutterClose() const {
    Microseconds close = 0;
    for (uint8_t i = 0; i < spec.markers; ++i)
      close = std::max(close, markers[i].offset + markers[i].pulse);
    return spec.start + close;
  }
  TrajectorySample *samples() const;
  const TrajectorySample *handoffSample(Timestamp at) const;
};

constexpr uint16_t cacheLimit = Protocol::Limits::VISIT_CACHE_SAMPLES;
struct CachedPath {
  uint32_t source, digest;
  uint16_t count;
  TrajectorySample samples[cacheLimit];
};
constexpr uint8_t cacheSlots = Protocol::Limits::VISIT_CACHE_SLOTS;
CachedPath cache[cacheSlots];
uint8_t nextSlot;

void remember(const Bank &b) {
  if (b.reused || b.spec.count > cacheLimit) return;
  auto &slot = cache[nextSlot];
  nextSlot = (nextSlot + 1) % cacheSlots;
  slot.source = b.id();
  slot.digest = b.digest;
  slot.count = b.spec.count;
  std::memcpy(slot.samples, b.samples(), slot.count * sizeof(TrajectorySample));
}

Outcome reuse(Bank &b, const Reuse &ref) {
  if (!ref.source || b.written)
    return REFUSE(Stale, "Expected a fresh visit bank");
  for (const auto &slot : cache) {
    if (slot.source != ref.source || slot.digest != ref.digest ||
        slot.count != b.spec.count ||
        slot.samples[slot.count - 1].t_offset != b.spec.duration)
      continue;
    std::memcpy(b.samples(), slot.samples,
                slot.count * sizeof(TrajectorySample));
    b.written = slot.count;
    b.reused = true;
    return nullptr;
  }
  return REFUSE(Unknown, "Unknown visit path");
}

Bank banks[2];
TrajectorySample *Bank::samples() const {
  return ::Trajectory::visitPool(this == banks ? 0 : 1);
}
const TrajectorySample *Bank::handoffSample(Timestamp at) const {
  const auto &lastMarker = markers[spec.markers - 1];
  const auto close = shutterClose();
  if (at < close &&
      (close - at > Protocol::Limits::MIRROR_LEAD_US ||
       at < spec.start + lastMarker.offset +
                std::max<uint16_t>(1000, spec.tolerance)))
    return nullptr;
  if (at >= end()) return samples() + spec.count - 1;
  const auto offset = at - spec.start;
  const auto *points = samples();
  uint16_t lo = 0, hi = spec.count;
  while (lo < hi) {
    const auto mid = lo + (hi - lo) / 2;
    if (points[mid].t_offset < offset)
      lo = mid + 1;
    else
      hi = mid;
  }
  return points[lo].t_offset == offset ? points + lo : nullptr;
}

struct Run {
  uint32_t id = 0, accepted = 0, finished = 0, events = 0, lastDigest = 0;
  Bank *active = nullptr, *queued = nullptr, *stage = nullptr;
  bool closed = true, stopping = false, started = false;
  bool splicing =
      false; // queued bank owns motion, active bank still owns capture
  Error fault = OK;
  uint8_t fired = 0, completed = 0;
  Timestamp lastTick = 0, stageDeadline = 0;
} run;

void emit(Event event) {
  event.tag = EVENT_TAG;
  event.run = run.id;
  event.at = Global::time.now();
  MirrorPosition left, right;
  Dac::committed(left, right);
  event.left = left;
  event.right = right;
  ++run.events;
  auto packet = Packet::Command::Trajectory::Create::SYN(0);
  packet.setData(&event, sizeof(event));
  Protocol::push(packet);
}

void notify(EventKind kind, const Bank &bank, Error reason = OK) {
  Event event{};
  event.kind = kind;
  event.visit = bank.id();
  event.marker = 255;
  event.status = reason;
  emit(event);
}

void close() {
  run.active = run.queued = run.stage = nullptr;
  run.closed = true;
  run.stopping = run.splicing = false;
  Dac::release();
  TrajectoryTiming::freeze();
}

void cancelNext(Error reason) {
  if (run.queued) notify(CANCELLED, *run.queued, reason);
  run.stage = run.queued = nullptr;
  run.splicing = false;
}

void fault(Error reason) {
  if (run.fault) return;
  run.fault = reason;
  if (run.active) notify(FAULT, *run.active, reason);
  cancelNext(reason);
}

void describe(uint8_t op, Status &out) {
  out.op = op;
  out.flags = (run.closed ? CLOSED : 0) | (run.stopping ? STOPPING : 0);
  out.fault = run.fault;
  out.run = run.id;
  out.active = run.active ? run.active->id() : 0;
  out.queued = run.queued ? run.queued->id() : 0;
  out.staged = run.stage ? run.stage->id() : 0;
  out.finished = run.finished;
  out.accepted = run.accepted;
  out.events = run.events;
  out.now = Global::time.now();
  MirrorPosition left, right;
  Dac::committed(left, right);
  out.left = left;
  out.right = right;
}

Outcome begin(const Begin &b) {
  if (!b.key.run || !b.key.visit || !b.tolerance ||
      b.tolerance > Protocol::Limits::VISIT_MAX_TOLERANCE_US || b.count < 2 ||
      b.count > MAX_SAMPLES || !b.markers ||
      b.markers > ::Protocol::Limits::VISIT_MARKERS || !b.duration ||
      b.duration > MAX_DURATION)
    return REFUSE(Range, "Visit dimensions outside limits");
  const auto now = Global::time.now();
  if (b.start <= now) return REFUSE(Late, "Visit start already passed");
  if (b.start - now > MAX_DURATION || b.start > UINT64_MAX - b.duration)
    return REFUSE(Range, "Visit start outside limits");
  if (run.closed) {
    if (b.key.run <= run.id || b.predecessor)
      return REFUSE(Stale, "Stale visit run");
    if (!::Trajectory::poolAvailable() || !::Capture::idle())
      return REFUSE(Owned, "Release previous tables and captures first");
    run = Run{};
    for (auto &slot : cache) slot.source = 0;
    nextSlot = 0;
    run.id = b.key.run;
    run.closed = false;
  }
  if (b.key.run != run.id || run.stopping || run.fault)
    return REFUSE(Closed, "Visit run unavailable");
  if (b.key.visit <= run.accepted || b.predecessor != run.accepted)
    return REFUSE(Stale, "Stale visit predecessor");
  if (run.queued) return REFUSE(Full, "Both visit banks reserved");
  if (run.active && !run.active->handoffSample(b.start))
    return REFUSE(Range, "Invalid visit splice time");
  run.stage = run.active == banks ? banks + 1 : banks;
  run.stageDeadline = b.start;
  *run.stage = Bank{};
  run.stage->spec = b;
  return nullptr;
}

Outcome append(Bank &b, const Data &d,
               Packet::Command::Trajectory::Inflated packet) {
  if (!d.count || d.count > Protocol::Limits::VISIT_CHUNK_SAMPLES ||
      d.first != b.written || d.first + d.count > b.spec.count ||
      packet.size != sizeof(Data) + d.count * sizeof(TrajectorySample))
    return REFUSE(Stale, "Expected ordered visit samples");
  auto *samples = b.samples();
  std::memcpy(samples + d.first, packet.data + sizeof(Data),
              d.count * sizeof(TrajectorySample));
  for (uint16_t i = d.first; i < d.first + d.count; ++i) {
    const auto t = samples[i].t_offset;
    if ((!i && t) || (i && t <= samples[i - 1].t_offset) ||
        t > b.spec.duration || (i + 1 == b.spec.count && t != b.spec.duration))
      return REFUSE(Range,
                    "Visit sample times must span zero to duration in order");
  }
  b.written += d.count;
  return nullptr;
}

Outcome mark(Bank &b, const Mark &m) {
  if (b.written != b.spec.count || m.marker != b.marked ||
      m.marker >= b.spec.markers || !m.cameras ||
      (m.cameras & ~(CAM_L | CAM_R)) || !m.pulse || !m.offset ||
      m.offset >= b.spec.duration || m.pulse >= b.spec.duration - m.offset)
    return REFUSE(Range, "Invalid visit marker");
  if (b.marked && m.offset < b.markers[b.marked - 1].offset)
    return REFUSE(Range, "Visit markers must be ordered by start time");
  for (uint8_t i = 0; i < b.marked; ++i) {
    const auto &prev = b.markers[i];
    if ((prev.cameras & m.cameras) && m.offset <= prev.offset + prev.pulse)
      return REFUSE(Range, "Visit markers overlap on the same camera");
  }
  b.markers[b.marked++] = m;
  return nullptr;
}

Outcome reserve(Bank &b) {
  if (Global::time.now() >= b.spec.start)
    return REFUSE(Late, "Missed visit queue deadline");
  const auto first = b.samples()[0];
  MirrorPosition left, right;
  if (run.active) {
    const auto *handoff = run.active->handoffSample(b.spec.start);
    if (!handoff) return REFUSE(Range, "Invalid visit splice time");
    const auto close = run.active->shutterClose();
    if (b.spec.start < close &&
        b.markers[0].offset <
            close - b.spec.start + Protocol::Limits::VISIT_TRIGGER_GAP_US)
      return REFUSE(Range, "Next trigger too close to predecessor release");
    left = handoff->left;
    right = handoff->right;
  } else {
    if (!::Capture::idle()) return REFUSE(Busy, "Capture engine is busy");
    Dac::committed(left, right);
  }
  if (std::memcmp(&left, &first.left, sizeof(left)) ||
      std::memcmp(&right, &first.right, sizeof(right)))
    return REFUSE(Range, "Visit does not start at handoff pose");
  if (!run.active) {
    if (Dac::owner() != Dac::Owner::VISIT) {
      Dac::claim(Dac::Owner::VISIT);
      TrajectoryTiming::start();
    }
    run.active = &b;
    run.started = false;
  } else
    run.queued = &b;
  run.accepted = b.id();
  run.lastDigest = b.digest;
  run.stage = nullptr;
  return nullptr;
}

Outcome apply(Packet::Command::Trajectory::Inflated packet) {
  const auto op = packet.data[0];
  size_t size = 0;
  switch (op) {
  case STATUS:
    size = 2;
    break;
  case BEGIN:
    size = sizeof(Begin);
    break;
  case DATA:
    size = sizeof(Data);
    break;
  case REUSE:
    size = sizeof(Reuse);
    break;
  case MARK:
    size = sizeof(Mark);
    break;
  case SEAL:
  case QUEUE_NEXT:
    size = sizeof(Seal);
    break;
  case STOP:
    size = sizeof(RunKey);
    break;
  case DISCARD:
    size = sizeof(Key);
    break;
  default:
    return REFUSE(Unknown, "Unknown visit operation");
  }
  if (packet.size < size || (op != DATA && packet.size != size))
    return REFUSE(Malformed, "Invalid visit payload size");
  if (op == STATUS)
    return packet.data[1] == 1
               ? nullptr
               : REFUSE(Malformed, "Invalid visit status request");
  const auto key = packet.as<Key>();
  if (key.op == BEGIN) {
    if (auto error = begin(packet.as<Begin>())) return error;
  } else if (key.run != run.id || !key.run)
    return REFUSE(Stale, "Stale visit run");
  else if (key.op == STOP) {
    if (run.closed) return nullptr;
    run.stopping = true;
    // Once motion has crossed the splice it must continue on the successor.
    if (!run.splicing) cancelNext(STOPPED);
    if (!run.started || !run.active || run.fault) {
      if (run.active && !run.fault) notify(CANCELLED, *run.active, STOPPED);
      if (::Capture::idle()) close();
    }
    return nullptr;
  } else if (run.closed || run.stopping || run.fault)
    return REFUSE(Closed, "Visit run unavailable");
  else if (key.op == QUEUE_NEXT && key.visit && key.visit == run.accepted &&
           packet.as<Seal>().digest == run.lastDigest)
    return nullptr;
  auto *b = run.stage;
  if (!b || b->id() != key.visit)
    return REFUSE(Stale, "No matching staged visit");
  if (key.op == DISCARD) {
    run.stage = nullptr;
    // The next phase-locked target may be planned after the discarded start.
    if (!run.accepted) run.stageDeadline = Global::time.now() + MAX_DURATION;
    return nullptr;
  }
  if (key.op == SEAL || key.op == QUEUE_NEXT) {
    if (packet.as<Seal>().digest != b->digest || b->written != b->spec.count ||
        b->marked != b->spec.markers)
      return REFUSE(Stale, "Incomplete visit or digest mismatch");
    if (key.op == SEAL) {
      if (!b->sealed) {
        const auto *samples = b->samples();
        for (uint16_t i = 0; i < b->spec.count; ++i)
          if (!Dac::inEnvelope(samples[i].left) ||
              !Dac::inEnvelope(samples[i].right))
            return REFUSE(Range, "Visit sample outside the voltage envelope");
        remember(*b);
      }
      b->sealed = true;
      return nullptr;
    }
    if (!b->sealed) return REFUSE(Stale, "Seal visit first");
    return reserve(*b);
  }
  if (b->sealed) return REFUSE(Closed, "Sealed visit is immutable");
  if (key.op == DATA) {
    if (auto error = append(*b, packet.as<Data>(), packet)) return error;
  } else if (key.op == REUSE) {
    if (auto error = reuse(*b, packet.as<Reuse>())) return error;
  } else if (key.op == MARK) {
    if (auto error = mark(*b, packet.as<Mark>())) return error;
  } else if (key.op != BEGIN)
    return REFUSE(Unknown, "Invalid visit operation");
  b->digest = digest(b->digest, packet.data, packet.size);
  return nullptr;
}

void drive(const Bank &b, Timestamp elapsed) {
  if (elapsed >= b.spec.duration) {
    const auto last = b.samples()[b.spec.count - 1];
    Dac::drive(last.left, last.right);
    return;
  }
  MirrorPosition left, right;
  TrajectoryTiming::beginEvaluation(true, TrajectoryTiming::cycles());
  ::Trajectory::interpolateVisit(&b - banks, b.spec.count, b.spec.duration,
                                 elapsed, left, right);
  Dac::drive(left, right);
  TrajectoryTiming::endEvaluation();
}

void fireMarker(const Bank &b, Timestamp elapsed) {
  if (run.stopping || run.fired == b.spec.markers) return;
  const auto offset = b.markers[run.fired].offset;
  if (elapsed < offset) return;

  ::Capture::VisitTrigger group[2];
  uint8_t count = 0;
  auto latest = std::min(b.spec.duration, offset + b.spec.tolerance);
  for (uint8_t i = run.fired; i < b.spec.markers && b.markers[i].offset == offset; ++i) {
    const auto &m = b.markers[i];
    // Intervening markers on the other eye do not constrain this pulse.
    auto deadline = b.spec.duration;
    for (uint8_t next = i + 1; next < b.spec.markers; ++next) {
      if (b.markers[next].cameras & m.cameras) {
        deadline = b.markers[next].offset;
        break;
      }
    }
    latest = std::min(latest, deadline - m.pulse - 1);
    group[count++] = {{b.id(), m.marker, 0}, m.cameras, m.pulse};
  }
  switch (::Capture::startVisit(group, count, b.spec.start + latest)) {
  case ::Capture::VisitStart::LATE: return fault(LATE);
  case ::Capture::VisitStart::BUSY: return fault(BUSY);
  case ::Capture::VisitStart::STARTED: run.fired += count; break;
  }
}

void finish(const Bank &b) {
  run.finished = b.id();
  notify(FINISHED, b);
  run.active = run.queued;
  run.queued = nullptr;
  run.started = false;
}

void splice(const Bank &b, const Bank &next, Timestamp elapsed) {
  if (!run.splicing && elapsed > next.spec.tolerance) return fault(LATE);
  if (run.fired != b.spec.markers) return fault(INCOMPLETE);
  run.splicing = true;
  // The successor starts at the scheduled timestamp. Keep the old bank and
  // its marker counters until Capture publishes the predecessor's last frame.
  // Capture keeps control of the pulse and strobe timeout during this window.
  drive(next, elapsed);
  if (Dac::refusedWrite()) return;
  if (!::Capture::idle()) {
    if (!run.stopping && elapsed > next.markers[0].offset + next.spec.tolerance)
      fault(BUSY);
    return;
  }
  if (run.completed != b.spec.markers) return fault(INCOMPLETE);
  finish(b);
  run.splicing = false;
  run.started = true;
  run.fired = run.completed = 0;
  notify(STARTED, next);
  if (elapsed < next.spec.duration) fireMarker(next, elapsed);
}
} // namespace

bool reserved() { return !run.closed; }
uint32_t activeRun() { return reserved() ? run.id : 0; }

Outcome handle(Packet::Command::Trajectory::Inflated packet, Status &out) {
  if (auto error = apply(packet)) return error;
  const auto op = packet.data[0];
  if (op != BEGIN && op != DATA && op != REUSE && op != MARK) describe(op, out);
  return nullptr;
}

void reset() {
  if (reserved()) {
    if (run.active && !run.fault) notify(CANCELLED, *run.active, DISABLED);
    cancelNext(DISABLED);
    close();
  }
}

void completed(uint32_t visit, uint8_t marker, uint8_t status,
               const CaptureResult &result, Timestamp release,
               const Edges (&eyes)[2]) {
  if (!run.active || run.active->id() != visit) return;
  const auto &b = *run.active;
  const auto &m = b.markers[marker];
  Error error = OK;
  if (status == TrajectoryFrame::CANCELLED)
    error = DISABLED;
  else if (status != TrajectoryFrame::OK)
    error = STROBE;
  else if (result.t_trigger > b.spec.start + m.offset + b.spec.tolerance)
    error = LATE;
  else if (release < result.t_trigger + m.pulse ||
           release - result.t_trigger - m.pulse > b.spec.tolerance)
    error = PULSE;
  if (!error)
    for (const auto &eye : eyes)
      if (eye.fall && eye.fall + b.spec.tolerance < result.t_trigger + m.pulse)
        error = STROBE;
  Event event{};
  event.kind = MARKER;
  event.status = error;
  event.visit = visit;
  event.frameId = result.frame_id;
  event.marker = marker;
  event.trigger = result.t_trigger;
  event.release = release;
  std::memcpy(event.eyes, eyes, sizeof(event.eyes));
  emit(event);
  ++run.completed;
  if (error && error != DISABLED) fault(error);
}

void tick() {
  if (!Global::system_enabled) return reset();
  if (!run.accepted && Global::time.now() >= run.stageDeadline) return close();
  if (run.fault) {
    if (run.stopping && ::Capture::idle()) close();
    return;
  }
  if (!run.active) return;
  auto &b = *run.active;
  const auto now = Global::time.now();
  if (now < b.spec.start) return;
  if ((!run.started && now - b.spec.start > b.spec.tolerance) ||
      (run.started && now - run.lastTick > b.spec.tolerance))
    return fault(LATE);
  if (!run.started) {
    run.started = true;
    run.fired = run.completed = 0;
    notify(STARTED, b);
  }
  run.lastTick = now;
  if (run.queued && run.queued->spec.start < b.end() &&
      now >= run.queued->spec.start)
    return splice(b, *run.queued, now - run.queued->spec.start);
  const auto elapsed = now - b.spec.start;
  drive(b, elapsed);
  if (Dac::refusedWrite()) return;
  if (elapsed >= b.spec.duration) {
    if (!::Capture::idle() ||
        (!run.stopping && run.completed != b.spec.markers))
      return fault(INCOMPLETE);
    if (run.stopping) {
      notify(CANCELLED, b, STOPPED);
      return close();
    }
    return finish(b);
  }
  fireMarker(b, elapsed);
}
} // namespace Visit
