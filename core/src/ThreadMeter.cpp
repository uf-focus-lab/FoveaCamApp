// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Native free-thread instrumentation meter (see ThreadMeter.h). System-library-
// only. The bin-ring math is the C++ port of C-18's `metering.ts`; the seqlock
// is the same even/odd + retry discipline as the SHM ring.

#include "ThreadMeter.h"

#include <algorithm>
#include <cmath>
#include <limits>

namespace Meter {

// ---- bin-ring (C-18 port) --------------------------------------------------

void ThreadMeter::rotate(Ring &r, int64_t now) {
  const int64_t steps = (now - r.binStart) / BIN_MS;
  if (steps <= 0)
    return;
  const uint32_t clears =
      steps < static_cast<int64_t>(BIN_COUNT) ? static_cast<uint32_t>(steps)
                                              : BIN_COUNT;
  for (uint32_t i = 0; i < clears; ++i) {
    r.cursor = (r.cursor + 1) % BIN_COUNT;
    r.bins[r.cursor] = 0;
  }
  r.binStart += steps * BIN_MS;
}

void ThreadMeter::recordEvent(Ring &r, int64_t now) {
  rotate(r, now);
  if (r.lastEventTs >= 0) {
    const double interval = static_cast<double>(now - r.lastEventTs);
    if (interval > r.bins[r.cursor])
      r.bins[r.cursor] = interval;
  }
  r.lastEventTs = now;
  r.count++;
}

double ThreadMeter::ringMax(Ring r, int64_t now) {
  rotate(r, now); // r is a by-value copy — safe to mutate on the probe side
  double m = 0;
  for (const double b : r.bins)
    if (b > m)
      m = b;
  const double inProgress =
      r.lastEventTs >= 0 ? static_cast<double>(now - r.lastEventTs) : 0.0;
  return std::max(m, inProgress);
}

void ThreadMeter::recordValue(Ring &r, int64_t now, double value) {
  rotate(r, now);
  if (value > r.bins[r.cursor])
    r.bins[r.cursor] = value;
  r.lastEventTs = now;
  r.count++;
}

double ThreadMeter::ringValueMax(Ring r, int64_t now) {
  rotate(r, now); // r is a by-value copy — safe to mutate on the probe side
  double m = 0;
  for (const double b : r.bins)
    if (b > m)
      m = b;
  return m; // pure windowed max — no in-progress interval term (values, not gaps)
}

StreamStat ThreadMeter::streamStat(const Ring &r, int64_t now,
                                   int64_t uptimeMs) {
  StreamStat s;
  s.count = r.count;
  s.ratePerSec = r.count / (static_cast<double>(uptimeMs) / 1000.0);
  s.maxIntervalMs = ringMax(r, now);
  return s;
}

// ---- construction ----------------------------------------------------------

ThreadMeter::ThreadMeter(std::string name, std::vector<std::string> inputs,
                         std::vector<std::string> outputs, int64_t nowMs)
    : name_(std::move(name)), inputNames_(std::move(inputs)),
      outputNames_(std::move(outputs)), createdAtMs_(nowMs) {
  for (Ring &r : block_.inputs)
    r.binStart = nowMs;
  for (Ring &r : block_.outputs)
    r.binStart = nowMs;
  block_.queueRing.binStart = nowMs;
  block_.ageRing.binStart = nowMs;
}

int32_t ThreadMeter::indexOf(const std::vector<std::string> &names,
                             const std::string &s) const {
  for (size_t i = 0; i < names.size() && i < MAX_STREAMS; ++i)
    if (names[i] == s)
      return static_cast<int32_t>(i);
  return -1;
}

// ---- writer side (single owning thread) — seqlock even/odd version ---------

void ThreadMeter::ingest(const std::string &stream, int64_t nowMs) {
  const int32_t i = indexOf(inputNames_, stream);
  if (i < 0)
    return;
  const uint64_t v = version_.load(std::memory_order_relaxed);
  version_.store(v + 1, std::memory_order_release); // odd
  // StoreStore fence: a release store orders PRIOR writes before itself, NOT the
  // SUBSEQUENT block mutations — without this the block writes could become
  // visible before the odd version on arm64, so a concurrent probe() reads a
  // torn block as consistent. Matches the ShmWrite.cpp beginSlot() discipline.
  std::atomic_thread_fence(std::memory_order_seq_cst);
  recordEvent(block_.inputs[i], nowMs);
  version_.store(v + 2, std::memory_order_release); // even
}

void ThreadMeter::emit(const std::string &stream, int64_t nowMs) {
  const int32_t i = indexOf(outputNames_, stream);
  if (i < 0)
    return;
  const uint64_t v = version_.load(std::memory_order_relaxed);
  version_.store(v + 1, std::memory_order_release); // odd
  std::atomic_thread_fence(std::memory_order_seq_cst); // StoreStore (see ingest)
  recordEvent(block_.outputs[i], nowMs);
  version_.store(v + 2, std::memory_order_release);
}

void ThreadMeter::begin(int64_t nowMs) {
  const uint64_t v = version_.load(std::memory_order_relaxed);
  version_.store(v + 1, std::memory_order_release); // odd
  std::atomic_thread_fence(std::memory_order_seq_cst); // StoreStore (see ingest)
  if (block_.openSpanAt < 0)
    block_.openSpanAt = nowMs;
  version_.store(v + 2, std::memory_order_release);
}

void ThreadMeter::end(int64_t nowMs) {
  const uint64_t v = version_.load(std::memory_order_relaxed);
  version_.store(v + 1, std::memory_order_release); // odd
  std::atomic_thread_fence(std::memory_order_seq_cst); // StoreStore (see ingest)
  if (block_.openSpanAt >= 0) {
    block_.busyMs += std::max<int64_t>(0, nowMs - block_.openSpanAt);
    block_.openSpanAt = -1;
  }
  version_.store(v + 2, std::memory_order_release);
}

void ThreadMeter::addBusy(double ms) {
  if (ms <= 0)
    return;
  const uint64_t v = version_.load(std::memory_order_relaxed);
  version_.store(v + 1, std::memory_order_release); // odd
  std::atomic_thread_fence(std::memory_order_seq_cst); // StoreStore (see ingest)
  block_.busyMs += ms;
  version_.store(v + 2, std::memory_order_release);
}

void ThreadMeter::drop(uint64_t n) {
  const uint64_t v = version_.load(std::memory_order_relaxed);
  version_.store(v + 1, std::memory_order_release); // odd
  std::atomic_thread_fence(std::memory_order_seq_cst); // StoreStore (see ingest)
  block_.dropTotal += n;
  version_.store(v + 2, std::memory_order_release);
}

void ThreadMeter::queueDepth(uint32_t depth, uint32_t capacity, int64_t nowMs) {
  const uint64_t v = version_.load(std::memory_order_relaxed);
  version_.store(v + 1, std::memory_order_release); // odd
  std::atomic_thread_fence(std::memory_order_seq_cst); // StoreStore (see ingest)
  block_.hasQueue = true;
  block_.queueCapacity = capacity;
  block_.queueLastDepth = depth;
  recordValue(block_.queueRing, nowMs, static_cast<double>(depth));
  version_.store(v + 2, std::memory_order_release); // even
}

void ThreadMeter::dispatched(const DispatchStat &frame, double ageMs,
                             int64_t nowMs) {
  const uint64_t v = version_.load(std::memory_order_relaxed);
  version_.store(v + 1, std::memory_order_release); // odd
  std::atomic_thread_fence(std::memory_order_seq_cst); // StoreStore (see ingest)
  auto &total = block_.dispatch;
  total.frames++;
  total.taps += frame.taps;
  total.totalMs += frame.totalMs;
  total.waitMs += frame.waitMs;
  for (uint32_t i = 0; i < COPY_KINDS; ++i) {
    total.copies[i].count += frame.copies[i].count;
    total.copies[i].bytes += frame.copies[i].bytes;
    total.copies[i].ms += frame.copies[i].ms;
  }
  if (!std::isnan(ageMs)) {
    block_.ageCount++;
    block_.ageLastMs = ageMs;
    block_.ageSumMs += ageMs;
    recordValue(block_.ageRing, nowMs, ageMs);
  }
  version_.store(v + 2, std::memory_order_release); // even
}

// ---- dispatch scope --------------------------------------------------------

static thread_local DispatchScope *t_scope = nullptr;

DispatchScope::DispatchScope(ThreadMeter *meter)
    : meter_(meter), outer_(t_scope), start_(std::chrono::steady_clock::now()),
      ageMs_(std::numeric_limits<double>::quiet_NaN()) {
  t_scope = this;
}

DispatchScope::~DispatchScope() {
  t_scope = outer_;
  if (!meter_)
    return;
  using namespace std::chrono;
  const auto now = steady_clock::now();
  frame_.totalMs = duration<double, std::milli>(now - start_).count();
  meter_->dispatched(
      frame_, ageMs_,
      duration_cast<milliseconds>(now.time_since_epoch()).count());
}

void DispatchScope::copied(CopyTo to, size_t bytes, double ms) {
  if (!t_scope)
    return;
  auto &copy = t_scope->frame_.copies[static_cast<uint32_t>(to)];
  copy.count++;
  copy.bytes += bytes;
  copy.ms += ms;
}

void DispatchScope::handed() {
  if (t_scope)
    t_scope->frame_.taps++;
}

void DispatchScope::waited(double ms) {
  if (t_scope)
    t_scope->frame_.waitMs += ms;
}

void DispatchScope::aged(double ms) {
  if (t_scope)
    t_scope->ageMs_ = ms;
}

// ---- probe side (any thread) — seqlock read of a consistent copy -----------

Snapshot ThreadMeter::probe(int64_t nowMs) const {
  Block copy;
  for (uint32_t tries = 0;; ++tries) {
    const uint64_t v1 = version_.load(std::memory_order_acquire);
    if ((v1 & 1) == 0) {
      copy = block_; // seqlock copy of the POD block
      std::atomic_thread_fence(std::memory_order_acquire);
      const uint64_t v2 = version_.load(std::memory_order_acquire);
      if (v1 == v2)
        break;
    }
    if (tries >= MAX_RETRIES) {
      copy = block_; // best-effort: a hot writer never blocks the probe
      break;
    }
  }

  Snapshot s;
  s.name = name_;
  s.startedAtMs = createdAtMs_;
  s.snapshotAtMs = nowMs;
  s.uptimeMs = std::max<int64_t>(1, nowMs - createdAtMs_);
  const double busy =
      copy.busyMs +
      (copy.openSpanAt >= 0 ? static_cast<double>(std::max<int64_t>(
                                  0, nowMs - copy.openSpanAt))
                            : 0.0);
  s.busyMs = busy;
  s.utilization = std::min(1.0, busy / static_cast<double>(s.uptimeMs));
  for (size_t i = 0; i < inputNames_.size() && i < MAX_STREAMS; ++i)
    s.inputs.push_back({inputNames_[i], streamStat(copy.inputs[i], nowMs, s.uptimeMs)});
  for (size_t i = 0; i < outputNames_.size() && i < MAX_STREAMS; ++i)
    s.outputs.push_back({outputNames_[i], streamStat(copy.outputs[i], nowMs, s.uptimeMs)});
  s.dropTotal = copy.dropTotal;
  if (copy.hasQueue) {
    s.hasQueue = true;
    s.queueDepth = copy.queueLastDepth;
    s.queueHighWater =
        static_cast<uint32_t>(ringValueMax(copy.queueRing, nowMs));
    s.queueCapacity = copy.queueCapacity;
  }
  s.dispatch = copy.dispatch;
  if (copy.ageCount) {
    s.frameAge.count = copy.ageCount;
    s.frameAge.lastMs = copy.ageLastMs;
    s.frameAge.meanMs = copy.ageSumMs / static_cast<double>(copy.ageCount);
    s.frameAge.maxMs = ringValueMax(copy.ageRing, nowMs);
  }
  return s;
}

} // namespace Meter
