// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include <Arduino.h>

#include <cstring>

#include <Protocol/Packet.h>
#include <Protocol/Protocol.h>

#include "Capture.h"
#include "Global.h"
#include "Streams.h"
#include "Trajectory.h"
#include "UniformTrajectory.h"
#include "Visit.h"

// See Streams.cpp: RAM2 on Teensy 4, plain storage on the host sim. Not
// zero-initialized on the MCU — sample validity is the `present` bitmap.
#ifndef DMAMEM
#define DMAMEM
#endif

namespace Trajectory {

namespace {

using Packet::Command::MirrorPosition;
using Packet::Command::TrajectoryFrame;
using Flag = Packet::Command::Trajectory::Flag;

// REJ texts below name these limits — keep them in sync.
static_assert(MAX_TABLES == 4 && MAX_SAMPLES == 4096 && MAX_MARKERS == 8,
              "update the REJ reason texts in Trajectory.cpp");

enum class State : uint8_t { FREE, LOADING, SEALED };

struct Marker {
  bool valid = false;
  Microseconds offset = 0;
  uint8_t cameras = 0;
  Microseconds pulse = 0;
};

struct Table {
  State state = State::FREE;
  bool uniform = false;
  uint8_t slot = 0;
  UniformTrajectory::Grid grid{1, 1};

  uint16_t base = 0;  // first pool index
  uint16_t count = 0; // samples
  Microseconds period = 0;
  uint8_t flags = 0;
  Marker markers[MAX_MARKERS];
};

DMAMEM TrajectorySample pool[MAX_SAMPLES];
// Two fixed slots per eye: active + replacement = 64 KiB total.
DMAMEM MirrorPosition uniformPool[MAX_TABLES][MAX_UNIFORM_SAMPLES];
static_assert(sizeof(uniformPool) == 65536, "compact active + replacement storage = 64 KiB");
uint32_t uniformPresent[MAX_TABLES][MAX_UNIFORM_SAMPLES / 32];
uint32_t present[MAX_SAMPLES / 32]; // bit per pool index: DATA received
Table tables[MAX_TABLES];

struct Playback {
  bool active = false;
  uint8_t id = 0;
  Timestamp tStart = 0;
  uint32_t cycles = 0; // 0 = forever
  // Marker crossing window: markers fire for absolute phase times m with
  // prev < m <= elapsed (first: 0 <= m <= elapsed).
  bool first = true;
  uint64_t prev = 0;
  // Per marker INDEX: the first cycle not yet fired (or BUSY-pushed). Only
  // ever binding across an atomic swap (v2.2.1), where table b's marker m may
  // sit later in the cycle than table a's marker m that already fired: the
  // window alone would fire it a second time in the same cycle.
  uint64_t nextCycle[MAX_MARKERS] = {};
};

Playback plays[3]; // 0 synced (legacy), 1 left, 2 right
Playback *current = &plays[0];
#define play (*current)
uint8_t lane(uint8_t flags) {
  return flags & Flag::LEFT_ONLY ? 1 : flags & Flag::RIGHT_ONLY ? 2 : 0;
}
bool anyRunning() {
  return plays[0].active || plays[1].active || plays[2].active;
}
// Merge a lane target into the pair evaluated for this single clock sample.
void compose(const Table &t, const MirrorPosition &left,
             const MirrorPosition &right, MirrorPosition &outLeft,
             MirrorPosition &outRight) {
  if (lane(t.flags) != 2) outLeft = left;
  if (lane(t.flags) != 1) outRight = right;
}

inline bool isPresent(uint16_t i) { return present[i >> 5] & (1u << (i & 31)); }
inline void setPresent(uint16_t i) { present[i >> 5] |= 1u << (i & 31); }
inline void clearPresent(uint16_t i) { present[i >> 5] &= ~(1u << (i & 31)); }

bool isRunning(uint8_t id) {
  for (const auto &p : plays)
    if (p.active && p.id == id)
      return true;
  return false;
}

// First-fit allocation of `count` contiguous pool slots, skipping `except`
// (the table being re-BEGUN). Returns false when no gap is large enough.
bool allocate(uint16_t count, uint8_t except, uint16_t &base) {
  uint16_t candidate = 0;
  for (;;) {
    if (uint32_t(candidate) + count > MAX_SAMPLES)
      return false;
    bool overlap = false;
    for (uint8_t i = 0; i < MAX_TABLES; i++) {
      const Table &t = tables[i];
      if (i == except || t.state == State::FREE || t.uniform)
        continue;
      if (candidate < t.base + t.count && t.base < candidate + count) {
        candidate = t.base + t.count; // jump past the blocker, retry
        overlap = true;
        break;
      }
    }
    if (!overlap) {
      base = candidate;
      return true;
    }
  }
}

// Sample i of a table, copied out of the packed pool.
inline TrajectorySample sample(const Table &t, uint16_t i) {
  TrajectorySample s;
  std::memcpy(&s, &pool[t.base + i], sizeof(s));
  return s;
}

uint16_t lerp(uint16_t a, uint16_t b, int64_t elapsed, int64_t span) {
  const int64_t num = (int64_t(b) - int64_t(a)) * elapsed;
  const int64_t step = (num >= 0 ? num + span / 2 : num - span / 2) / span;
  return static_cast<uint16_t>(int64_t(a) + step);
}

// The table's mirror target at phase `phase` (0 <= phase < period).
void positionAt(const Table &t, uint32_t phase, MirrorPosition &left,
                MirrorPosition &right) {
  if (t.uniform) {
    const auto segment = UniformTrajectory::segment(t.grid, phase);
    MirrorPosition a, value;
    std::memcpy(&a, &uniformPool[t.slot][segment.a], sizeof(a));
    if (t.flags & Flag::STEP) value = a;
    else {
      MirrorPosition b;
      std::memcpy(&b, &uniformPool[t.slot][segment.b], sizeof(b));
      value = UniformTrajectory::interpolate(a, b, segment.fraction);
    }
    left = right = value; // drive() publishes only the selected eye.
    return;
  }
  // A final sample at period is only the incoming one-sided endpoint: since
  // phase < period it is never selected as a, and phase zero selects sample0.
  // i = last sample with t_offset <= phase; none -> wrap to the last sample
  // of the previous cycle.
  uint16_t lo = 0, hi = t.count; // search [lo, hi)
  while (lo < hi) {
    const uint16_t mid = lo + (hi - lo) / 2;
    if (sample(t, mid).t_offset <= phase)
      lo = mid + 1;
    else
      hi = mid;
  }
  const bool wrapped = lo == 0;
  const uint16_t i = wrapped ? t.count - 1 : lo - 1;
  const TrajectorySample a = sample(t, i);
  if (t.flags & Flag::STEP) {
    left = a.left;
    right = a.right;
    return;
  }
  const uint16_t j = (i + 1) % t.count;
  const TrajectorySample b = sample(t, j);
  // Segment [ta, tb) in the same phase frame as `phase`.
  const int64_t ta = int64_t(a.t_offset) - (wrapped ? int64_t(t.period) : 0);
  const int64_t tb =
      int64_t(b.t_offset) + (!wrapped && j <= i ? int64_t(t.period) : 0);
  const int64_t span = tb - ta;
  const int64_t elapsed = int64_t(phase) - ta;
  if (span <= 0) { // single-sample table: constant
    left = a.left;
    right = a.right;
    return;
  }
  for (uint8_t c = 0; c < 4; c++) {
    left.ch[c] = lerp(a.left.ch[c], b.left.ch[c], elapsed, span);
    right.ch[c] = lerp(a.right.ch[c], b.right.ch[c], elapsed, span);
  }
}

void halt() {
  play.active = false;
  if (!anyRunning()) {
    Streams::release(); // release after the final lane
    TrajectoryTiming::freeze();
  }
}

FrameResult emptyResult(uint8_t id, Timestamp t) {
  FrameResult r{};
  r.stream = id;
  r.t_trigger = t;
  return r;
}

struct Crossing {
  uint8_t marker;
  uint32_t cycle;
  uint64_t at; // elapsed µs since t_start
};

// Fires every marker whose phase time lies in the crossing window ending at
// `elapsed`, in time order. Only the latest crossing of each marker counts
// (a stalled loop never bursts a backlog of triggers).
void fireMarkers(const Table &t, uint64_t elapsed) {
  Crossing due[MAX_MARKERS];
  uint8_t n = 0;
  for (uint8_t m = 0; m < MAX_MARKERS; m++) {
    const Marker &mk = t.markers[m];
    if (!mk.valid || elapsed < mk.offset)
      continue;
    uint64_t k = (elapsed - mk.offset) / t.period;
    if (play.cycles && k >= play.cycles)
      k = play.cycles - 1;
    const uint64_t at = k * t.period + mk.offset;
    if (at > elapsed || (!play.first && at <= play.prev) ||
        k < play.nextCycle[m])
      continue;
    play.nextCycle[m] = k + 1; // consumed whether it fires or pushes BUSY
    // Insertion sort by time (n <= MAX_MARKERS).
    uint8_t pos = n++;
    while (pos > 0 && due[pos - 1].at > at) {
      due[pos] = due[pos - 1];
      pos--;
    }
    due[pos] = Crossing{m, static_cast<uint32_t>(k), at};
  }
  for (uint8_t i = 0; i < n; i++) {
    const Marker &mk = t.markers[due[i].marker];
    const Capture::MarkerOrigin origin{play.id, due[i].marker, due[i].cycle};
    if (!Capture::enqueueMarker(origin, mk.cameras, mk.pulse))
      push(play.id, due[i].marker, due[i].cycle, TrajectoryFrame::BUSY,
           emptyResult(play.id, play.tStart + due[i].at));
  }
}

} // namespace

// ---- SET ops
// ------------------------------------------------------------------

const char *begin(uint8_t id, uint16_t sampleCount, Microseconds period,
                  uint8_t flags, bool uniform) {
  if (Visit::reserved()) return "Visit run owns trajectory banks";
  if (id >= MAX_TABLES)
    return "Trajectory id out of range (max 4 tables)";
  if (isRunning(id))
    return "Trajectory is running (STOP it first)";
  if (sampleCount == 0)
    return "Trajectory needs at least one sample";
  if (sampleCount > MAX_SAMPLES)
    return "Trajectory too long (max 4096 samples total)";
  if (period == 0)
    return "Trajectory period must be > 0";
  if ((flags & ~(Flag::STEP | Flag::LEFT_ONLY | Flag::RIGHT_ONLY)) ||
      (flags & Flag::LEFT_ONLY && flags & Flag::RIGHT_ONLY))
    return "Unknown trajectory flags";
  uint16_t base = 0;
  uint8_t slot = 0;
  if (uniform) {
    if (lane(flags) == 0) return "Uniform trajectory requires exactly one eye lane";
    if (sampleCount > MAX_UNIFORM_SAMPLES) return "Uniform trajectory exceeds 2048 samples per eye";
    if (period < sampleCount) return "Uniform grid timestamps must be unique (period >= count)";
    const uint8_t first = lane(flags) == 1 ? 0 : 2;
    for (slot = first; slot < first + 2; ++slot) {
      bool used = false;
      for (uint8_t other = 0; other < MAX_TABLES; ++other)
        if (other != id && tables[other].state != State::FREE && tables[other].uniform && tables[other].slot == slot) used = true;
      if (!used) break;
    }
    if (slot == first + 2) return "Uniform eye slots full (active + replacement)";
  }
  if (!uniform && !allocate(sampleCount, id, base))
    return "Trajectory pool full (max 4096 samples total; DELETE a table)";
  Table &t = tables[id];
  t = Table{};
  t.state = State::LOADING;
  t.base = base;
  t.uniform = uniform;
  t.slot = slot;
  t.grid = UniformTrajectory::Grid(period, sampleCount);

  t.count = sampleCount;
  t.period = period;
  t.flags = flags;
  if (uniform) std::memset(uniformPresent[slot], 0, sizeof(uniformPresent[slot]));
  else for (uint16_t i = 0; i < sampleCount; i++) clearPresent(base + i);
  return nullptr;
}

const char *data(uint8_t id, uint16_t firstIndex, uint8_t count,
                 const uint8_t *samples, bool uniform) {
  if (id >= MAX_TABLES || tables[id].state == State::FREE)
    return "Unknown trajectory id (BEGIN first)";
  Table &t = tables[id];
  if (t.state != State::LOADING)
    return "Trajectory already committed (BEGIN again to reload)";
  if (t.uniform != uniform) return "DATA format does not match BEGIN format";
  if (count == 0 || count > (uniform ? Packet::Command::Trajectory::UNIFORM_CHUNK_SAMPLES : CHUNK_SAMPLES))
    return uniform ? "DATA_UNIFORM chunk must carry 1..30 samples" : "DATA chunk must carry 1..12 samples";
  if (uint32_t(firstIndex) + count > t.count)
    return "DATA chunk past the end of the table";
  if (uniform) {
    std::memcpy(&uniformPool[t.slot][firstIndex], samples, size_t(count) * sizeof(MirrorPosition));
    for (uint16_t i = firstIndex; i < firstIndex + count; ++i)
      uniformPresent[t.slot][i >> 5] |= 1u << (i & 31);
    return nullptr;
  }
  std::memcpy(&pool[t.base + firstIndex], samples,
              size_t(count) * sizeof(TrajectorySample));
  for (uint16_t i = 0; i < count; i++)
    setPresent(t.base + firstIndex + i);
  return nullptr;
}

const char *mark(uint8_t id, uint8_t marker, Microseconds offset,
                 uint8_t cameras, Microseconds pulse) {
  if (id >= MAX_TABLES || tables[id].state == State::FREE)
    return "Unknown trajectory id (BEGIN first)";
  if (isRunning(id))
    return "Trajectory is running (STOP it first)";
  if (marker >= MAX_MARKERS)
    return "Marker index out of range (max 8 markers per table)";
  Table &t = tables[id];
  if (cameras == 0) { // clear
    t.markers[marker] = Marker{};
    return nullptr;
  }
  if (offset >= t.period)
    return "Marker offset must be < period";
  if (pulse == 0)
    return "Marker pulse must be > 0";
  if (!Capture::camerasSupported(cameras))
    return "Unsupported camera mask for a marker";
  t.markers[marker] = Marker{true, offset, cameras, pulse};
  return nullptr;
}

const char *commit(uint8_t id) {
  if (id >= MAX_TABLES || tables[id].state == State::FREE)
    return "Unknown trajectory id (BEGIN first)";
  Table &t = tables[id];
  if (t.state == State::SEALED)
    return "Trajectory already committed";
  for (uint16_t i = 0; i < t.count; i++)
    if (t.uniform ? !(uniformPresent[t.slot][i >> 5] & (1u << (i & 31))) : !isPresent(t.base + i))
      return "Trajectory incomplete: every sample index must be uploaded";
  for (uint16_t i = 0; !t.uniform && i < t.count; i++) {
    const Microseconds off = sample(t, i).t_offset;
    if (off > t.period || (off == t.period && i + 1 != t.count))
      return "Sample offset must be < period except the final terminal endpoint";
    if (off == t.period && (t.count < 2 || sample(t, 0).t_offset != 0))
      return "Terminal endpoint requires phase-zero sample and at least two samples";
    if (i > 0 && off <= sample(t, i - 1).t_offset)
      return "Sample offsets must be strictly increasing";
  }
  t.state = State::SEALED;
  return nullptr;
}

const char *start(uint8_t id, Timestamp tStart, uint32_t cycles) {
  if (id >= MAX_TABLES || tables[id].state == State::FREE)
    return "Unknown trajectory id (BEGIN first)";
  if (tables[id].state != State::SEALED)
    return "Trajectory not committed (COMMIT first)";
  const uint8_t targetLane = lane(tables[id].flags);
  if ((targetLane == 0 && (plays[1].active || plays[2].active)) ||
      (targetLane != 0 && plays[0].active))
    return "A trajectory is already running (incompatible lane)";
  current = &plays[targetLane];
  if (play.active) {
    // v2.2.1 ATOMIC SWAP: START {b, t_start, cycles} while table a plays is
    // accepted iff b != a is committed (checked above), b.period == a.period
    // and t_start == a's recorded t_start (exact µs; 0 = "now" never
    // matches). The playing table becomes b IN PLACE: the phase clock
    // (tStart / first / prev) and every marker's crossing state (by index)
    // carry over — no HOLD, no pre-position, no Streams::claim, no push. The
    // next tick drives b's position at the same phase (an ARMED run keeps
    // pre-positioning, now at b's phase 0). `cycles` replaces the
    // budget (still counted from t_start). Table a stays committed (the host
    // DELETEs it); a capture a's marker already started completes and pushes
    // with a's id. Any other START while running keeps the REJ below.
    if (id != play.id && tables[id].period == tables[play.id].period &&
        tStart == play.tStart) {
      play.id = id;
      play.cycles = cycles;
      return nullptr;
    }
    return "A trajectory is already running (STOP it first)";
  }
  const Timestamp now = Global::time.now();
  if (!anyRunning()) TrajectoryTiming::start();
  play = Playback{};
  play.active = true;
  play.id = id;
  play.cycles = cycles;
  play.tStart = tStart == 0 ? now : tStart;
  if (play.tStart < now) {
    // Joining a run already in progress: only FUTURE marker phases fire.
    play.first = false;
    play.prev = now - play.tStart;
  }
  if (Streams::owner() != Streams::Owner::TRAJECTORY)
    Streams::claim();
  return nullptr;
}

const char *stop(uint8_t id) {
  if (id >= MAX_TABLES || tables[id].state == State::FREE)
    return "Unknown trajectory id";
  if (isRunning(id)) {
    current = &plays[lane(tables[id].flags)];
    halt();
  }
  return nullptr; // not running: idempotent
}

const char *remove(uint8_t id) {
  if (id >= MAX_TABLES)
    return "Trajectory id out of range (max 4 tables)";
  if (isRunning(id)) {
    current = &plays[lane(tables[id].flags)];
    halt();
  }
  tables[id] = Table{};
  return nullptr;
}

bool running() { return anyRunning() || Visit::reserved(); }

bool poolAvailable() {
  for (const auto &t : tables)
    if (t.state != State::FREE) return false;
  return !anyRunning();
}

static_assert(2 * Visit::MAX_SAMPLES == MAX_SAMPLES);
TrajectorySample *visitPool(uint8_t bank) {
  return pool + bank * Visit::MAX_SAMPLES;
}

void interpolateVisit(uint8_t bank, uint16_t count, Microseconds period,
                      Microseconds elapsed, MirrorPosition &left, MirrorPosition &right) {
  Table t;
  t.base = bank * Visit::MAX_SAMPLES;
  t.count = count;
  t.period = period;
  positionAt(t, elapsed, left, right);
}

namespace {
struct PendingTick {
  bool evaluated = false;
  bool playing = false;
  bool ended = false;
  uint64_t elapsed = 0;
  uint64_t total = 0;
};

// Evaluate every active lane first. No marker can observe a half-composed
// pair, and both eyes use the same sampled time even when the bus blocks.
void evaluateLane(Timestamp now, MirrorPosition &outLeft,
                  MirrorPosition &outRight, PendingTick &pending) {
  if (!play.active) return;
  if (!Global::system_enabled || Streams::owner() != Streams::Owner::TRAJECTORY) {
    play.active = false;
    push(play.id, TrajectoryFrame::NO_MARKER, 0, TrajectoryFrame::CANCELLED,
         emptyResult(play.id, now));
    return;
  }
  const Table &t = tables[play.id];
  pending.evaluated = true;
  pending.playing = now >= play.tStart;
  if (pending.playing) {
    pending.elapsed = now - play.tStart;
    pending.total = uint64_t(play.cycles) * t.period;
    pending.ended = play.cycles != 0 && pending.elapsed >= pending.total;
    if (pending.ended) pending.elapsed = pending.total;
  }
  MirrorPosition left, right;
  // Armed runs pre-position at phase zero. A finite run's last tick retains
  // its previous phase-zero-at-end convention before releasing to HOLD.
  positionAt(t, static_cast<uint32_t>(pending.elapsed % t.period), left, right);
  compose(t, left, right, outLeft, outRight);
}

void completeLane(const PendingTick &pending) {
  if (!pending.playing) return;
  const Table &t = tables[play.id];
  fireMarkers(t, pending.elapsed);
  play.first = false;
  play.prev = pending.elapsed;
  if (pending.ended) {
    const uint8_t id = play.id;
    const uint32_t cycles = play.cycles;
    halt();
    push(id, TrajectoryFrame::NO_MARKER, cycles, TrajectoryFrame::ENDED,
         emptyResult(id, play.tStart + pending.total));
  }
}
} // namespace

void cancelAll() {
  Visit::reset();
  TrajectoryTiming::freeze();
  const Timestamp now = Global::time.now();
  for (auto &p : plays) {
    if (!p.active) continue;
    p.active = false;
    push(p.id, TrajectoryFrame::NO_MARKER, 0, TrajectoryFrame::CANCELLED,
         emptyResult(p.id, now));
  }
  Streams::release();
}

void tick() {
  if (Visit::reserved()) return Visit::tick();
  if (!anyRunning()) return;
  const uint32_t sampledAt = TrajectoryTiming::cycles();
  const Timestamp now = Global::time.now();
  bool playing = false;
  for (const auto &p : plays) playing |= p.active && now >= p.tStart;
  TrajectoryTiming::beginEvaluation(playing, sampledAt);
  MirrorPosition left, right;
  Streams::snapshot(left, right);
  PendingTick pending[3];
  bool evaluated = false;
  for (uint8_t i = 0; i < 3; ++i) {
    current = &plays[i];
    evaluateLane(now, left, right, pending[i]);
    evaluated |= pending[i].evaluated;
  }
  // drive() publishes this pair inside its final APPLY-edge IRQ window and
  // returns after the synchronous transfer. Only then may markers trigger.
  if (evaluated) Streams::drive(left, right);
  TrajectoryTiming::endEvaluation();
  for (uint8_t i = 0; i < 3; ++i) {
    current = &plays[i];
    completeLane(pending[i]);
  }
  if (!anyRunning()) TrajectoryTiming::freeze();
}

void push(uint8_t id, uint8_t marker, uint32_t cycle, uint8_t status,
          const FrameResult &result) {
  TrajectoryFrame frame{};
  frame.id = id;
  frame.marker = marker;
  frame.cycle = cycle;
  frame.status = status;
  frame.result = result;
  auto packet = Packet::Command::Trajectory::Create::SYN(0);
  packet.setData(&frame, sizeof(frame));
  // SYN pushes always go out (Protocol::send would swallow seq 0) — same
  // direct write as the LOG macro.
  if (COBS::tx.encode(packet.finalize()))
    TrajectoryTiming::write(COBS::tx.data(), COBS::tx.size());
}

} // namespace Trajectory
