// Copyright (c) 2026 Yuxuan Zhang. MIT license.
#include <Arduino.h>
#include <algorithm>
#include <cstring>

#include "Capture.h"
#include "Global.h"
#include "Streams.h"
#include "Trajectory.h"
#include "Visit.h"

namespace Visit {
namespace {
struct Bank {
  Begin spec{};
  Mark markers[::Trajectory::MAX_MARKERS]{};
  uint32_t digest = 0x811c9dc5;
  uint16_t written = 0;
  uint8_t marked = 0;
  bool sealed = false, reused = false;

  uint32_t id() const { return spec.key.visit; }
  Timestamp end() const { return spec.start + spec.duration; }
  Timestamp shutterClose() const {
    const auto &last = markers[spec.markers - 1];
    return spec.start + last.offset + last.pulse;
  }
  TrajectorySample *samples() const;
  const TrajectorySample *handoffSample(Timestamp at) const;
};

constexpr uint16_t cacheLimit = 512;
struct CachedPath {
  uint32_t source, digest;
  uint16_t count;
  TrajectorySample samples[cacheLimit];
};
constexpr uint8_t cacheSlots = 6;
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

const char *reuse(Bank &b, const Reuse &ref) {
  if (!ref.source || b.written) return "Expected a fresh visit bank";
  for (const auto &slot : cache) {
    if (slot.source != ref.source || slot.digest != ref.digest || slot.count != b.spec.count ||
        slot.samples[slot.count - 1].t_offset != b.spec.duration) continue;
    std::memcpy(b.samples(), slot.samples, slot.count * sizeof(TrajectorySample));
    b.written = slot.count;
    b.reused = true;
    return nullptr;
  }
  return "Unknown visit path";
}

Bank banks[2];
TrajectorySample *Bank::samples() const { return ::Trajectory::visitPool(this == banks ? 0 : 1); }
const TrajectorySample *Bank::handoffSample(Timestamp at) const {
  const auto &lastMarker = markers[spec.markers - 1];
  if (at < shutterClose() && (shutterClose() - at > 5350 ||
      at < spec.start + lastMarker.offset + std::max<uint16_t>(1000, spec.tolerance))) return nullptr;
  if (at >= end()) return samples() + spec.count - 1;
  const auto offset = at - spec.start;
  const auto *points = samples();
  uint16_t lo = 0, hi = spec.count;
  while (lo < hi) {
    const auto mid = lo + (hi - lo) / 2;
    if (points[mid].t_offset < offset) lo = mid + 1;
    else hi = mid;
  }
  return points[lo].t_offset == offset ? points + lo : nullptr;
}

struct Run {
  uint32_t id = 0, accepted = 0, finished = 0, events = 0, lastDigest = 0;
  Bank *active = nullptr, *queued = nullptr, *stage = nullptr;
  bool closed = true, stopping = false, started = false;
  bool splicing = false; // queued bank owns motion, active bank still owns capture
  Error fault = OK;
  uint8_t fired = 0, completed = 0;
  Timestamp lastTick = 0, stageDeadline = 0;
} run;

void emit(Event event) {
  event.tag = 0xf0;
  event.run = run.id;
  event.at = Global::time.now();
  MirrorPosition left, right;
  Streams::committed(left, right);
  event.left = left;
  event.right = right;
  ++run.events;
  auto packet = Packet::Command::Trajectory::Create::SYN(0);
  packet.setData(&event, sizeof(event));
  if (COBS::tx.encode(packet.finalize()))
    TrajectoryTiming::write(COBS::tx.data(), COBS::tx.size());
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
  Streams::release();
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
  out.version = 1;
  out.flags = SPLICE | MIRROR_LEAD | SAMPLE_CACHE | (run.closed ? CLOSED : 0) | (run.stopping ? STOPPING : 0);
  out.fault = run.fault;
  out.run = run.id;
  out.active = run.active ? run.active->id() : 0;
  out.queued = run.queued ? run.queued->id() : 0;
  out.staged = run.stage ? run.stage->id() : 0;
  out.finished = run.finished;
  out.accepted = run.accepted;
  out.events = run.events;
  out.now = Global::time.now();
  out.maxSamples = MAX_SAMPLES;
  out.maxMarkers = ::Trajectory::MAX_MARKERS;
  out.maxDuration = MAX_DURATION;
  MirrorPosition left, right;
  Streams::committed(left, right);
  out.left = left;
  out.right = right;
}

const char *begin(const Begin &b) {
  if (!b.key.run || !b.key.visit || !b.tolerance || b.tolerance > 5000 ||
      b.count < 2 || b.count > MAX_SAMPLES || !b.markers ||
      b.markers > ::Trajectory::MAX_MARKERS || !b.duration || b.duration > MAX_DURATION)
    return "Visit dimensions outside limits";
  const auto now = Global::time.now();
  if (b.start <= now || b.start - now > MAX_DURATION || b.start > UINT64_MAX - b.duration)
    return "Invalid visit start";
  if (run.closed) {
    if (b.key.run <= run.id || b.predecessor) return "Stale visit run";
    if (!::Trajectory::poolAvailable() || !Capture::idle() || Streams::active() != Streams::INVALID_ID)
      return "Release previous tables, streams and captures first";
    run = Run{};
    for (auto &slot : cache) slot.source = 0;
    nextSlot = 0;
    run.id = b.key.run;
    run.closed = false;
  }
  if (b.key.run != run.id || run.stopping || run.fault) return "Visit run unavailable";
  if (b.key.visit <= run.accepted || b.predecessor != run.accepted) return "Stale visit predecessor";
  if (run.queued) return "Both visit banks reserved";
  if (run.active && !run.active->handoffSample(b.start)) return "Invalid visit splice time";
  run.stage = run.active == banks ? banks + 1 : banks;
  run.stageDeadline = b.start;
  *run.stage = Bank{};
  run.stage->spec = b;
  return nullptr;
}

const char *append(Bank &b, const Data &d, Packet::Command::Trajectory::Inflated packet) {
  if (!d.count || d.count > 11 || d.first != b.written ||
      d.first + d.count > b.spec.count ||
      packet.size != sizeof(Data) + d.count * sizeof(TrajectorySample))
    return "Expected ordered visit samples";
  auto *samples = b.samples();
  std::memcpy(samples + d.first, packet.data + sizeof(Data), d.count * sizeof(TrajectorySample));
  for (uint16_t i = d.first; i < d.first + d.count; ++i) {
    const auto t = samples[i].t_offset;
    if ((!i && t) || (i && t <= samples[i-1].t_offset) || t > b.spec.duration ||
        (i + 1 == b.spec.count && t != b.spec.duration))
      return "Visit sample times must span zero to duration in order";
  }
  b.written += d.count;
  return nullptr;
}

const char *mark(Bank &b, const Mark &m) {
  if (b.written != b.spec.count || m.marker != b.marked || m.marker >= b.spec.markers ||
      !m.cameras || (m.cameras & ~(CAM_L | CAM_R)) || !m.pulse ||
      !m.offset || m.offset >= b.spec.duration || m.pulse >= b.spec.duration - m.offset)
    return "Invalid visit marker";
  if (b.marked) {
    const auto &prev = b.markers[b.marked - 1];
    if (m.offset <= prev.offset + prev.pulse) return "Visit markers overlap";
  }
  b.markers[b.marked++] = m;
  return nullptr;
}

const char *reserve(Bank &b) {
  if (Global::time.now() >= b.spec.start) return "Missed visit queue deadline";
  const auto first = b.samples()[0];
  MirrorPosition left, right;
  if (run.active) {
    const auto *handoff = run.active->handoffSample(b.spec.start);
    if (!handoff) return "Invalid visit splice time";
    const auto close = run.active->shutterClose();
    if (b.spec.start < close && b.markers[0].offset < close - b.spec.start + 2000)
      return "Next trigger too close to predecessor release";
    left = handoff->left;
    right = handoff->right;
  } else {
    if (!Capture::idle()) return "Capture engine is busy";
    Streams::committed(left, right);
  }
  if (std::memcmp(&left, &first.left, sizeof(left)) || std::memcmp(&right, &first.right, sizeof(right)))
    return "Visit does not start at handoff pose";
  if (!run.active) {
    if (Streams::owner() != Streams::Owner::TRAJECTORY) {
      Streams::claim();
      TrajectoryTiming::start();
    }
    run.active = &b;
    run.started = false;
  } else run.queued = &b;
  run.accepted = b.id();
  run.lastDigest = b.digest;
  run.stage = nullptr;
  return nullptr;
}

const char *apply(Packet::Command::Trajectory::Inflated packet) {
  const auto key = packet.as<Key>();
  if (key.op == STATUS)
    return packet.size == 2 && packet.data[1] == 1 ? nullptr : "Unknown visit protocol";
  if (key.op == BEGIN) {
    if (packet.size != sizeof(Begin)) return "Invalid visit header";
    if (auto error = begin(packet.as<Begin>())) return error;
  } else if (key.run != run.id || !key.run) return "Stale visit run";
  else if (key.op == STOP) {
    if (packet.size != 5) return "Invalid visit stop";
    if (run.closed) return nullptr;
    run.stopping = true;
    // Once motion has crossed the splice it must continue on the successor.
    if (!run.splicing) cancelNext(STOPPED);
    if (!run.started || !run.active || run.fault) {
      if (run.active && !run.fault) notify(CANCELLED, *run.active, STOPPED);
      if (Capture::idle()) close();
    }
    return nullptr;
  } else if (run.closed || run.stopping || run.fault) return "Visit run unavailable";
  else if (key.op == QUEUE_NEXT && packet.size == sizeof(Seal) &&
           key.visit && key.visit == run.accepted && packet.as<Seal>().digest == run.lastDigest)
    return nullptr;
  auto *b = run.stage;
  if (!b || b->id() != key.visit) return "No matching staged visit";
  if (key.op == DISCARD && packet.size == sizeof(Key)) {
    run.stage = nullptr;
    // The next phase-locked target may be planned after the discarded start.
    if (!run.accepted) run.stageDeadline = Global::time.now() + MAX_DURATION;
    return nullptr;
  }
  if (key.op == SEAL || key.op == QUEUE_NEXT) {
    if (packet.size != sizeof(Seal) || packet.as<Seal>().digest != b->digest ||
        b->written != b->spec.count || b->marked != b->spec.markers)
      return "Incomplete visit or digest mismatch";
    if (key.op == SEAL) {
      if (!b->sealed) remember(*b);
      b->sealed = true;
      return nullptr;
    }
    if (!b->sealed) return "Seal visit first";
    return reserve(*b);
  }
  if (b->sealed) return "Sealed visit is immutable";
  if (key.op == DATA) {
    if (auto error = append(*b, packet.as<Data>(), packet)) return error;
  } else if (key.op == REUSE) {
    if (packet.size != sizeof(Reuse)) return "Invalid visit reference";
    if (auto error = reuse(*b, packet.as<Reuse>())) return error;
  } else if (key.op == MARK) {
    if (packet.size != sizeof(Mark)) return "Invalid marker size";
    if (auto error = mark(*b, packet.as<Mark>())) return error;
  } else if (key.op != BEGIN) return "Invalid visit operation";
  for (size_t i = 0; i < packet.size; ++i)
    b->digest = (b->digest ^ packet.data[i]) * 0x01000193u;
  return nullptr;
}

void drive(const Bank &b, Timestamp elapsed) {
  if (elapsed >= b.spec.duration) {
    const auto last = b.samples()[b.spec.count - 1];
    Streams::drive(last.left, last.right);
    return;
  }
  MirrorPosition left, right;
  TrajectoryTiming::beginEvaluation(true, TrajectoryTiming::cycles());
  ::Trajectory::interpolateVisit(&b - banks, b.spec.count, b.spec.duration, elapsed, left, right);
  Streams::drive(left, right);
  TrajectoryTiming::endEvaluation();
}

void fireMarker(const Bank &b, Timestamp elapsed) {
  if (run.stopping || run.fired == b.spec.markers) return;
  const auto &m = b.markers[run.fired];
  if (elapsed < m.offset) return;
  const auto at = Global::time.now() - b.spec.start;
  const auto deadline = run.fired + 1 < b.spec.markers
      ? b.markers[run.fired + 1].offset : b.spec.duration;
  if (at - m.offset > b.spec.tolerance || at + m.pulse >= deadline)
    return fault(LATE);
  if (!Capture::enqueueMarker({ORIGIN, m.marker, b.id()}, m.cameras, m.pulse))
    return fault(BUSY);
  ++run.fired;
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
  if (!Capture::idle()) {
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

const char *handle(Packet::Command::Trajectory::Inflated packet, Status &out) {
  if (auto error = apply(packet)) return error;
  const auto op = packet.data[0];
  if (op != BEGIN && op != DATA && op != REUSE && op != MARK) describe(op, out);
  return nullptr;
}

void reset() {
  if (!reserved()) return;
  if (run.active && !run.fault) notify(CANCELLED, *run.active, DISABLED);
  cancelNext(DISABLED);
  close();
}

void completed(uint32_t visit, uint8_t marker, uint8_t status, const FrameResult &result,
               Timestamp release, const Edges (&eyes)[2]) {
  if (!run.active || run.active->id() != visit) return;
  const auto &b = *run.active;
  const auto &m = b.markers[marker];
  Error error = OK;
  if (status == TrajectoryFrame::CANCELLED) error = DISABLED;
  else if (status != TrajectoryFrame::OK) error = STROBE;
  else if (result.t_trigger > b.spec.start + m.offset + b.spec.tolerance) error = LATE;
  else if (release < result.t_trigger + m.pulse ||
           release - result.t_trigger - m.pulse > b.spec.tolerance) error = PULSE;
  if (!error) for (const auto &eye : eyes)
    if (eye.fall && eye.fall + b.spec.tolerance < result.t_trigger + m.pulse) error = STROBE;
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
    if (run.stopping && Capture::idle()) close();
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
  if (run.queued && run.queued->spec.start < b.end() && now >= run.queued->spec.start)
    return splice(b, *run.queued, now - run.queued->spec.start);
  const auto elapsed = now - b.spec.start;
  drive(b, elapsed);
  if (elapsed >= b.spec.duration) {
    if (!Capture::idle() || (!run.stopping && run.completed != b.spec.markers))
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
