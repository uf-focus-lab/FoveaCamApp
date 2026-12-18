// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include <Arduino.h>

#include <algorithm>
#include <cstring>

#include <Protocol/Packet.h>
#include <Protocol/Protocol.h>

#include "Capture.h"
#include "Dac.h"
#include "Global.h"
#include "Trajectory.h"
#include "UniformTrajectory.h"
#include "Visit.h"

// RAM2 on Teensy 4, plain storage on the host sim. Not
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
static_assert(MAX_TABLES == 4 && MAX_SAMPLES == 4096 && MAX_MARKERS == 256 &&
                  Protocol::Limits::CUBIC_SAMPLES == 2048,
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
  uint8_t order[MAX_MARKERS];
  uint16_t markerCount = 0;
};

DMAMEM TrajectorySample pool[MAX_SAMPLES];
// One compact slot per table id.
DMAMEM MirrorPosition uniformPool[MAX_TABLES][MAX_UNIFORM_SAMPLES];
static_assert(sizeof(uniformPool) == 65536, "compact table storage = 64 KiB");
uint32_t uniformPresent[MAX_TABLES][MAX_UNIFORM_SAMPLES / 32];
uint32_t present[MAX_SAMPLES / 32]; // bit per pool index: DATA received
Table tables[MAX_TABLES];

struct Playback {
  bool active = false;
  uint8_t id = 0;
  Timestamp tStart = 0;
  uint32_t cycles = 0; // 0 = forever
  Timestamp trimStart = 0;
  int32_t delayUs = 0;
  int32_t remainderNs = 0;
  // Marker crossing window: markers fire for absolute phase times m with
  // prev < m <= elapsed (first: 0 <= m <= elapsed).
  uint64_t nextMarkerUs = 0;
  bool first = true;
  uint64_t prev = 0;
};

Playback plays[2];
uint8_t lane(uint8_t flags) { return flags & Flag::RIGHT_ONLY ? 1 : 0; }
bool anyRunning() { return plays[0].active || plays[1].active; }

inline bool isPresent(uint16_t i) { return present[i >> 5] & (1u << (i & 31)); }
inline void setPresent(uint16_t i) { present[i >> 5] |= 1u << (i & 31); }
inline void clearPresent(uint16_t i) { present[i >> 5] &= ~(1u << (i & 31)); }

bool isRunning(uint8_t id) {
  for (const auto &p : plays)
    if (p.active && p.id == id) return true;
  return false;
}

// First-fit allocation of `count` contiguous pool slots, skipping `except`
// (the table being re-BEGUN). Returns false when no gap is large enough.
bool allocate(uint16_t count, uint8_t except, uint16_t &base) {
  uint16_t candidate = 0;
  for (;;) {
    if (uint32_t(candidate) + count > MAX_SAMPLES) return false;
    bool overlap = false;
    for (uint8_t i = 0; i < MAX_TABLES; i++) {
      const Table &t = tables[i];
      if (i == except || t.state == State::FREE || t.uniform) continue;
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

MirrorPosition cubicPositionAt(const Table &t, uint32_t phase) {
  // Search segment end times. A shared knot belongs to the following segment.
  // The last end is the period, so even a delayed tick needs at most 10 probes.
  uint16_t lo = 0, hi = t.count / 2 - 1;
  while (lo < hi) {
    const uint16_t mid = lo + (hi - lo) / 2;
    if (sample(t, 2 * mid + 1).t_offset <= phase)
      lo = mid + 1;
    else
      hi = mid;
  }
  const auto a = sample(t, 2 * lo);
  if (phase == a.t_offset) return a.left;
  const auto b = sample(t, 2 * lo + 1);
  const double u = double(phase - a.t_offset) / (b.t_offset - a.t_offset);
  const double v = 1.0 - u;
  const double w0 = v * v * v, w1 = 3.0 * v * v * u;
  const double w2 = 3.0 * v * u * u, w3 = u * u * u;
  MirrorPosition value;
  for (uint8_t c = 0; c < 4; ++c) {
    const double code = w0 * a.left.ch[c] + w1 * a.right.ch[c] +
                        w2 * b.left.ch[c] + w3 * b.right.ch[c];
    value.ch[c] = static_cast<uint16_t>(code + 0.5);
  }
  // The Bézier weights preserve the convex voltage envelope. Independent
  // DAC rounding can move a pair sum one code past the common-mode limit.
  const int32_t centre = 2 * int32_t(Global::bias_voltage);
  const int32_t tolerance = Protocol::Limits::COMMON_MODE_TOLERANCE;
  for (uint8_t c = 0; c < 4; c += 2) {
    const int32_t sum = int32_t(value.ch[c]) + value.ch[c + 1];
    value.ch[c + 1] +=
        std::clamp(sum, centre - tolerance, centre + tolerance) - sum;
  }
  return value;
}

// The table's mirror target at phase `phase` (0 <= phase < period).
void positionAt(const Table &t, uint32_t phase, MirrorPosition &left,
                MirrorPosition &right) {
  if (t.uniform) {
    const auto segment = UniformTrajectory::segment(t.grid, phase);
    MirrorPosition a, value;
    std::memcpy(&a, &uniformPool[t.slot][segment.a], sizeof(a));
    if (t.flags & Flag::STEP)
      value = a;
    else {
      MirrorPosition b;
      std::memcpy(&b, &uniformPool[t.slot][segment.b], sizeof(b));
      value = UniformTrajectory::interpolate(a, b, segment.fraction);
    }
    left = right = value; // drive() publishes only the selected eye.
    return;
  }
  if (t.flags & Flag::CUBIC) {
    left = right = cubicPositionAt(t, phase);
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

void halt(Playback &play) {
  play.active = false;
  if (!anyRunning()) {
    Dac::release(); // release after the final lane
    TrajectoryTiming::freeze();
  }
}

CaptureResult emptyResult(Timestamp t) {
  CaptureResult r{};
  r.t_trigger = t;
  return r;
}

// Only the newest crossing per marker is eligible after a stall. Between
// markers the DAC loop needs a single comparison, even for 256 exposures.
void fireMarkers(const Table &t, Playback &play, uint64_t elapsed) {
  if (!t.markerCount || elapsed < play.nextMarkerUs) return;
  const uint64_t end = play.cycles ? std::min(elapsed, uint64_t(play.cycles) * t.period - 1) : elapsed;
  const uint64_t begin = std::max<uint64_t>(play.first ? 0 : play.prev + 1,
      end >= t.period ? end - t.period + 1 : 0);
  if (begin > end) return;
  uint64_t cycle = begin / t.period;
  uint64_t base = cycle * t.period;
  const auto last = t.order + t.markerCount;
  auto next = std::lower_bound(t.order, last, begin - base,
      [&](uint8_t m, uint64_t phase) { return t.markers[m].offset < phase; });
  while (true) {
    if (next == last) {
      next = t.order;
      base += t.period;
      ++cycle;
    }
    const auto index = *next++;
    const Marker &mk = t.markers[index];
    play.nextMarkerUs = base + mk.offset;
    if (play.nextMarkerUs > end) return;
    const Capture::Marker origin{play.id, index, uint32_t(cycle)};
    if (!Capture::start(Capture::Origin::PERIODIC, origin, mk.cameras, mk.pulse))
      push(play.id, index, origin.cycle, TrajectoryFrame::BUSY,
           emptyResult(play.tStart + play.nextMarkerUs));
  }
}

Outcome validateCubic(const Table &t) {
  const auto first = sample(t, 0);
  Microseconds previousEnd = 0;
  MirrorPosition previousPose = first.left;
  for (uint16_t i = 0; i < t.count; i += 2) {
    const auto a = sample(t, i), b = sample(t, i + 1);
    if (a.t_offset != previousEnd || b.t_offset <= a.t_offset ||
        b.t_offset > t.period)
      return REFUSE(Range,
                    "Cubic segments must be contiguous with positive durations");
    if (std::memcmp(&previousPose, &a.left, sizeof(MirrorPosition)) != 0)
      return REFUSE(Range, "Cubic segments must meet at matching endpoints");
    if (!Dac::inEnvelope(a.left) || !Dac::inEnvelope(a.right) ||
        !Dac::inEnvelope(b.left) || !Dac::inEnvelope(b.right))
      return REFUSE(Range, "Cubic control outside the voltage envelope");
    previousEnd = b.t_offset;
    previousPose = b.right;
  }
  if (previousEnd != t.period ||
      std::memcmp(&previousPose, &first.left, sizeof(MirrorPosition)) != 0)
    return REFUSE(Range, "Cubic table must close at the period with a matching "
                         "endpoint");
  return nullptr;
}

Outcome validateSamples(const Table &t) {
  for (uint16_t i = 0; i < t.count; i++) {
    if (t.uniform) {
      if (!Dac::inEnvelope(uniformPool[t.slot][i]))
        return REFUSE(Range, "Uniform sample outside the voltage envelope");
      continue;
    }
    const auto value = sample(t, i);
    if (!Dac::inEnvelope(lane(t.flags) == 0 ? value.left : value.right))
      return REFUSE(Range, "Trajectory sample outside the voltage envelope");
    const auto off = value.t_offset;
    if (off > t.period || (off == t.period && i + 1 != t.count))
      return REFUSE(
          Range,
          "Sample offset must be < period except the final terminal endpoint");
    if (off == t.period && (t.count < 2 || sample(t, 0).t_offset != 0))
      return REFUSE(Range, "Terminal endpoint requires phase-zero sample and "
                           "at least two samples");
    if (i > 0 && off <= sample(t, i - 1).t_offset)
      return REFUSE(Range, "Sample offsets must be strictly increasing");
  }
  return nullptr;
}

} // namespace

Outcome begin(uint8_t id, uint16_t sampleCount, Microseconds period,
              uint8_t flags, bool uniform) {
  if (Visit::reserved())
    return REFUSE(Owned, "Visit run owns trajectory banks");
  if (id >= MAX_TABLES)
    return REFUSE(Range, "Trajectory id out of range (max 4 tables)");
  if (isRunning(id))
    return REFUSE(Owned, "Trajectory is running (STOP it first)");
  if (sampleCount == 0)
    return REFUSE(Range, "Trajectory needs at least one sample");
  if (sampleCount > MAX_SAMPLES)
    return REFUSE(Range, "Trajectory too long (max 4096 samples total)");
  if (period == 0) return REFUSE(Range, "Trajectory period must be > 0");
  const uint8_t eye = flags & (Flag::LEFT_ONLY | Flag::RIGHT_ONLY);
  if ((flags & ~(Flag::STEP | Flag::LEFT_ONLY | Flag::RIGHT_ONLY | Flag::CUBIC)) ||
      (eye != Flag::LEFT_ONLY && eye != Flag::RIGHT_ONLY))
    return REFUSE(Range, "Exactly one trajectory eye is required");
  if (flags & Flag::CUBIC) {
    if (uniform || (flags & Flag::STEP))
      return REFUSE(Range, "Cubic tables require timestamped non-step data");
    if ((sampleCount & 1) || sampleCount > Protocol::Limits::CUBIC_SAMPLES)
      return REFUSE(Range, "Cubic tables require 2 to 2048 records in pairs");
  }
  uint16_t base = 0;
  if (uniform && (sampleCount > MAX_UNIFORM_SAMPLES || period < sampleCount))
    return REFUSE(Range, "Invalid uniform grid size or period");
  if (!uniform && !allocate(sampleCount, id, base))
    return REFUSE(
        Full, "Trajectory pool full (max 4096 samples total; DELETE a table)");
  Table &t = tables[id];
  t = Table{};
  t.state = State::LOADING;
  t.base = base;
  t.uniform = uniform;
  t.slot = id;
  t.grid = UniformTrajectory::Grid(period, sampleCount);

  t.count = sampleCount;
  t.period = period;
  t.flags = flags;
  if (uniform)
    std::memset(uniformPresent[id], 0, sizeof(uniformPresent[id]));
  else
    for (uint16_t i = 0; i < sampleCount; i++) clearPresent(base + i);
  return nullptr;
}

Outcome data(uint8_t id, uint16_t firstIndex, uint8_t count,
             const uint8_t *samples, bool uniform) {
  if (id >= MAX_TABLES || tables[id].state == State::FREE)
    return REFUSE(Unknown, "Unknown trajectory id (BEGIN first)");
  Table &t = tables[id];
  if (t.state != State::LOADING)
    return REFUSE(Closed,
                  "Trajectory already committed (BEGIN again to reload)");
  if (t.uniform != uniform)
    return REFUSE(Malformed, "DATA format does not match BEGIN format");
  const auto limit = uniform ? Protocol::Limits::UNIFORM_CHUNK_SAMPLES
                             : Protocol::Limits::CHUNK_SAMPLES;
  if (count == 0 || count > limit)
    return REFUSE(Range, "Invalid trajectory chunk size");
  if (uint32_t(firstIndex) + count > t.count)
    return REFUSE(Range, "DATA chunk past the end of the table");
  if (uniform) {
    std::memcpy(&uniformPool[t.slot][firstIndex], samples,
                size_t(count) * sizeof(MirrorPosition));
    for (uint16_t i = firstIndex; i < firstIndex + count; ++i)
      uniformPresent[t.slot][i >> 5] |= 1u << (i & 31);
    return nullptr;
  }
  std::memcpy(&pool[t.base + firstIndex], samples,
              size_t(count) * sizeof(TrajectorySample));
  for (uint16_t i = 0; i < count; i++) setPresent(t.base + firstIndex + i);
  return nullptr;
}

Outcome mark(uint8_t id, uint8_t marker, Microseconds offset, uint8_t cameras,
             Microseconds pulse) {
  if (id >= MAX_TABLES || tables[id].state == State::FREE)
    return REFUSE(Unknown, "Unknown trajectory id (BEGIN first)");
  if (isRunning(id))
    return REFUSE(Owned, "Trajectory is running (STOP it first)");
  Table &t = tables[id];
  if (cameras == 0) { // clear
    t.markers[marker] = Marker{};
    return nullptr;
  }
  if (offset >= t.period)
    return REFUSE(Range, "Marker offset must be < period");
  if (pulse == 0) return REFUSE(Range, "Marker pulse must be > 0");
  if (!Capture::camerasSupported(cameras))
    return REFUSE(Range, "Unsupported camera mask for a marker");
  t.markers[marker] = Marker{true, offset, cameras, pulse};
  return nullptr;
}

Outcome commit(uint8_t id) {
  if (id >= MAX_TABLES || tables[id].state == State::FREE)
    return REFUSE(Unknown, "Unknown trajectory id (BEGIN first)");
  Table &t = tables[id];
  if (t.state == State::SEALED)
    return REFUSE(Closed, "Trajectory already committed");
  for (uint16_t i = 0; i < t.count; i++)
    if (t.uniform ? !(uniformPresent[t.slot][i >> 5] & (1u << (i & 31)))
                  : !isPresent(t.base + i))
      return REFUSE(
          Stale, "Trajectory incomplete: every sample index must be uploaded");
  const auto failure =
      (t.flags & Flag::CUBIC) ? validateCubic(t) : validateSamples(t);
  if (failure) return failure;
  t.state = State::SEALED;
  return nullptr;
}

Outcome start(uint8_t id, Timestamp tStart, uint32_t cycles) {
  if (id >= MAX_TABLES || tables[id].state == State::FREE)
    return REFUSE(Unknown, "Unknown trajectory id (BEGIN first)");
  if (tables[id].state != State::SEALED)
    return REFUSE(Stale, "Trajectory not committed (COMMIT first)");
  if (!Global::system_enabled)
    return REFUSE(Disabled, "Mirror drivers are disabled");
  if (Visit::reserved()) return REFUSE(Owned, "A visit owns the DAC");
  if (!anyRunning() && !Capture::idle())
    return REFUSE(Busy, "Capture in progress");
  auto &play = plays[lane(tables[id].flags)];
  if (play.active) return REFUSE(Owned, "A trajectory already owns this eye");
  const Timestamp now = Global::time.now();
  if (!anyRunning()) TrajectoryTiming::start();
  // MARK can edit sealed tables until START. Index once outside the DAC loop.
  auto &table = tables[id];
  table.markerCount = 0;
  for (uint16_t m = 0; m < MAX_MARKERS; ++m)
    if (table.markers[m].valid) table.order[table.markerCount++] = uint8_t(m);
  std::sort(table.order, table.order + table.markerCount, [&](uint8_t a, uint8_t b) {
    const auto x = table.markers[a].offset, y = table.markers[b].offset;
    return x < y || (x == y && a < b);
  });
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
  if (Dac::owner() != Dac::Owner::PERIODIC) Dac::claim(Dac::Owner::PERIODIC);
  return nullptr;
}

// One correction per cycle. Reserve the last 16 ms for stretching the
// return, with guards on both sides. No marker, active stroke or table
// index changes during feedback. Fractional microseconds carry forward.
constexpr uint32_t TrimSpan = Protocol::Limits::TRIM_SPAN_US;
constexpr uint32_t TrimLead = TrimSpan + Protocol::Limits::TRIM_GUARD_US;
Outcome trim(uint8_t id, uint32_t cycle, int32_t delayNs) {
  if (!isRunning(id)) return REFUSE(Stale, "No running trajectory");
  const Table &t = tables[id];
  auto &p = plays[lane(t.flags)];
  if (!(t.flags & Flag::CUBIC) || p.cycles || t.period < Protocol::Limits::TRIM_MIN_PERIOD_US ||
      delayNs < -Protocol::Limits::TRIM_MAX_NS || delayNs > Protocol::Limits::TRIM_MAX_NS)
    return REFUSE(Range, "Invalid raster trim");
  for (uint16_t i = 0; i < t.markerCount; ++i) {
    const auto &m = t.markers[t.order[i]];
    if (uint64_t(m.offset) + m.pulse > t.period - Protocol::Limits::TRIM_CLEAR_US)
      return REFUSE(Range, "No clear flyback for trim");
  }
  const auto now = Global::time.now();
  if (!t.markerCount || p.trimStart || now < p.tStart ||
      (now - p.tStart) / t.period != cycle ||
      (now - p.tStart) % t.period >= t.period - TrimLead)
    return REFUSE(Stale, "Missed raster trim window");
  p.trimStart = p.tStart + (uint64_t(cycle) + 1) * t.period - TrimLead;
  const int32_t total = p.remainderNs + delayNs;
  p.delayUs = (total + (total < 0 ? -500 : 500)) / 1000;
  p.remainderNs = total - 1000 * p.delayUs;
  return nullptr;
}

Outcome stop(uint8_t id) {
  if (id >= MAX_TABLES || tables[id].state == State::FREE)
    return REFUSE(Unknown, "Unknown trajectory id");
  if (isRunning(id)) {
    halt(plays[lane(tables[id].flags)]);
  }
  return nullptr; // not running: idempotent
}

Outcome remove(uint8_t id) {
  if (id >= MAX_TABLES)
    return REFUSE(Range, "Trajectory id out of range (max 4 tables)");
  if (isRunning(id)) {
    halt(plays[lane(tables[id].flags)]);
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
                      Microseconds elapsed, MirrorPosition &left,
                      MirrorPosition &right) {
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
void evaluateLane(Playback &play, Timestamp now, MirrorPosition &outLeft,
                  MirrorPosition &outRight, PendingTick &pending) {
  if (!play.active) return;
  if (!Global::system_enabled || Dac::owner() != Dac::Owner::PERIODIC) {
    play.active = false;
    push(play.id, TrajectoryFrame::NO_MARKER, 0, TrajectoryFrame::CANCELLED,
         emptyResult(now));
    return;
  }
  const Table &t = tables[play.id];
  pending.evaluated = true;
  pending.playing = now >= play.tStart;
  if (pending.playing) {
    pending.elapsed = now - play.tStart;
    if (play.trimStart && now >= play.trimStart) {
      const auto dt = now - play.trimStart;
      if (dt >= TrimSpan) {
        play.tStart += play.delayUs;
        pending.elapsed = now - play.tStart;
        play.trimStart = 0;
      } else {
        // Smoothstep gives unit playback speed at both ends. Worst-case
        // transient speed increase is 1.5 * 300 / 16000 (< 2.82%).
        const float u = static_cast<float>(uint32_t(dt)) / TrimSpan;
        const float delay = play.delayUs * u * u * (3.f - 2.f * u);
        pending.elapsed -= int32_t(delay + (delay < 0 ? -.5f : .5f));
      }
    }
    pending.total = uint64_t(play.cycles) * t.period;
    pending.ended = play.cycles != 0 && pending.elapsed >= pending.total;
    if (pending.ended) pending.elapsed = pending.total;
  }
  MirrorPosition left, right;
  // Armed runs pre-position at phase zero. A finite run's last tick retains
  // its previous phase-zero-at-end convention before releasing to HOLD.
  positionAt(t, static_cast<uint32_t>(pending.elapsed % t.period), left, right);
  if (lane(t.flags) == 0)
    outLeft = left;
  else
    outRight = right;
}

void completeLane(Playback &play, const PendingTick &pending) {
  if (!pending.playing) return;
  const Table &t = tables[play.id];
  fireMarkers(t, play, pending.elapsed);
  play.first = false;
  play.prev = pending.elapsed;
  if (pending.ended) {
    const uint8_t id = play.id;
    const uint32_t cycles = play.cycles;
    halt(play);
    push(id, TrajectoryFrame::NO_MARKER, cycles, TrajectoryFrame::ENDED,
         emptyResult(play.tStart + pending.total));
  }
}
} // namespace

void clear() {
  Visit::reset();
  TrajectoryTiming::freeze();
  const Timestamp now = Global::time.now();
  for (auto &p : plays) {
    if (!p.active) continue;
    p.active = false;
    push(p.id, TrajectoryFrame::NO_MARKER, 0, TrajectoryFrame::CANCELLED,
         emptyResult(now));
  }
  Dac::release();
  for (auto &table : tables) table = Table{};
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
  Dac::committed(left, right);
  PendingTick pending[2];
  bool evaluated = false;
  for (uint8_t i = 0; i < 2; ++i) {
    evaluateLane(plays[i], now, left, right, pending[i]);
    evaluated |= pending[i].evaluated;
  }
  // drive() publishes this pair inside its final APPLY-edge IRQ window and
  // returns after the synchronous transfer. Only then may markers trigger.
  if (evaluated) Dac::drive(left, right);
  TrajectoryTiming::endEvaluation();
  if (Dac::refusedWrite()) return;
  for (uint8_t i = 0; i < 2; ++i) completeLane(plays[i], pending[i]);
  if (!anyRunning()) TrajectoryTiming::freeze();
}

void push(uint8_t id, uint16_t marker, uint32_t cycle, uint8_t status,
          const CaptureResult &result) {
  TrajectoryFrame frame{};
  frame.id = id;
  frame.marker = marker;
  frame.cycle = cycle;
  frame.status = status;
  frame.result = result;
  auto packet = Packet::Command::Trajectory::Create::SYN(0);
  packet.setData(&frame, sizeof(frame));
  Protocol::push(packet);
}

} // namespace Trajectory
