// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// See Pipe.h. No N-API here: the `core.Pipe` namespace is src/Pipe.cpp.

#ifdef _WIN32
#include "ShmWindows.h"
#endif
#include <SteadyTime.h>
#include <Pipe.h>
#include <utils/thread.h>

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstring>
#include <map>
#include <optional>
#include <sstream>
#include <stdexcept>

namespace Pipe {
namespace {

// Distinct-from-live segment naming: `/fv.p<base36(fnv1a32(id))>.g<gen>` — the
// 'p' marks a pipe segment, keeping it clear of the writer's topic-key names.
uint32_t fnv1a32(const std::string &s) {
  uint32_t h = 2166136261u;
  for (const unsigned char c : s) {
    h ^= c;
    h *= 16777619u;
  }
  return h;
}

std::string base36(uint32_t v) {
  static constexpr char digits[] = "0123456789abcdefghijklmnopqrstuvwxyz";
  if (v == 0)
    return "0";
  std::string out;
  while (v > 0) {
    out.push_back(digits[v % 36]);
    v /= 36;
  }
  std::reverse(out.begin(), out.end());
  return out;
}

std::string pipeSegmentName(const std::string &id, uint32_t generation) {
  std::ostringstream ss;
  ss << "/fv.p" << base36(fnv1a32(id)) << ".g" << generation;
#ifdef _WIN32
  return ShmRing::uniqueWindowsSegmentName(ss.str());
#else
  const auto name = ss.str();
  if (name.size() > 31)
    throw std::runtime_error("pipe segment name exceeds 31 characters: " + name);
  return name;
#endif
}

PipeSpec withCapacityDefaults(PipeSpec spec) {
  if (spec.maxWidth == 0) spec.maxWidth = spec.width;
  if (spec.maxHeight == 0) spec.maxHeight = spec.height;
  if (spec.maxBytes == 0) spec.maxBytes = spec.bytesPerFrame;
  return spec;
}

// Age of a device timestamp in the host clock domain; none for a stamp from an
// uncalibrated camera or a test's tick count, which lies outside any real age.
std::optional<double> trustedAgeMs(uint64_t deviceTimestamp) {
  constexpr double PLAUSIBLE_MS = 60'000;
  if (!deviceTimestamp)
    return std::nullopt;
  const double ms =
      static_cast<double>(Arv::steadyNowNs() -
                          static_cast<int64_t>(deviceTimestamp)) /
      1e6;
  return std::abs(ms) < PLAUSIBLE_MS ? std::optional(ms) : std::nullopt;
}

} // namespace

// ---- Publisher (collapsed — offer writes on the producer thread) ----------

Publisher::Publisher(PipeSpec spec, uint32_t epoch)
    : spec_(withCapacityDefaults(std::move(spec))), epoch_(epoch),
      meter_(std::string("pipe:") + spec_.id, {"frame"}, {"shm"}, Arv::steadyNowMs()) {
  if (spec_.bytesPerFrame == 0)
    throw std::runtime_error("pipe bytesPerFrame must be positive");
  if (spec_.ringDepth == 0)
    return;
  shmName_ = pipeSegmentName(spec_.id, epoch);
  // The segment header carries the MAX dims (ring capacity); each frame's
  // active w/h rides the slot header (v3).
  segment_ = std::make_unique<ShmRing::Segment>(
      shmName_, epoch, static_cast<int>(spec_.maxHeight),
      static_cast<int>(spec_.maxWidth), static_cast<int>(spec_.channels),
      spec_.ringDepth, /*onCreate=*/nullptr,
      /*slotBytesOverride=*/spec_.maxBytes);
}

void Publisher::offer(const void *data, const FrameInfo &info,
                      const ShmRing::FrameMeta &meta, const ShareFrame &share) {
  const int64_t now = Arv::steadyNowMs();
  // The producer thread is the meter's SOLE writer: record the arrival. (Convert
  // cost lives in B's converter meter now — C-21; attributing it here too would
  // double-count. This meter's busy = the SHM WRITE below.)
  meter_.ingest("frame", now);

  // Element size (bytes per channel; 1 for U8, 4 for CV_32FC1) folds into the
  // tight-packed byte math so non-U8 mats (Disparity32F) publish uncorrupted.
  const size_t elemBytes = info.bytesPerElement ? info.bytesPerElement : 1;
  // v5: an OPAQUE variable-length blob (compression bricks) sets payloadBytes —
  // the write is that many contiguous bytes and the slot records the length,
  // while width/height/origin keep the SOURCE frame's identity. 0 = a normal
  // dim-derived frame (every existing producer — path byte-for-byte unchanged).
  const bool opaque = info.payloadBytes > 0;
  const size_t dimsBytes =
      static_cast<size_t>(info.width) * info.height * info.channels * elemBytes;
  const size_t activeBytes = opaque ? info.payloadBytes : dimsBytes;
  if (data == nullptr || info.channels != spec_.channels ||
      info.width > spec_.maxWidth || info.height > spec_.maxHeight ||
      activeBytes > spec_.maxBytes) {
    meter_.drop(); // over the max footprint → the pipe must be re-advertised
    return;
  }
  // The consumer gate detaches the producer at refcount 0; this is the net.
  if (closed_.load(std::memory_order_acquire) ||
      refcount_.load(std::memory_order_acquire) == 0)
    return;
  const bool toRing =
      shed_.keep(meta.deviceTimestamp, ringHz_.load(std::memory_order_acquire));
  if (toRing) {
    writeRing(data, info, meta, activeBytes);
    meter_.emit("shm", now);
  }
  const bool toTaps = hasTaps_.load(std::memory_order_acquire);
  if (toTaps) {
    std::scoped_lock lock(tapMutex_);
    for (auto &tap : taps_)
      tap.offer(data, info, meta, share);
  }
  if (!toRing && !toTaps)
    return;
  bytesTotal_.fetch_add(activeBytes, std::memory_order_relaxed);
  if (const auto age = trustedAgeMs(meta.deviceTimestamp))
    Meter::DispatchScope::aged(*age);
}

// Seqlock-write the ACTIVE frame tight-packed into the head of the max slot, on
// the producer's thread. The reader consumes only `activeBytes`.
void Publisher::writeRing(const void *data, const FrameInfo &info,
                          const ShmRing::FrameMeta &meta, size_t activeBytes) {
  const bool opaque = info.payloadBytes > 0;
  const Meter::Stopwatch writing;
  const uint32_t slot = segment_->beginSlot();
  auto *dst = static_cast<uint8_t *>(segment_->slotData(slot));
  const auto *src = static_cast<const uint8_t *>(data);
  if (opaque) {
    std::memcpy(dst, src, info.payloadBytes);
  } else {
    const size_t rowBytes = info.height ? activeBytes / info.height : 0;
    const size_t stride = info.stride ? info.stride : rowBytes;
    for (uint32_t y = 0; y < info.height; ++y)
      std::memcpy(dst + static_cast<size_t>(y) * rowBytes,
                  src + static_cast<size_t>(y) * stride, rowBytes);
  }
  segment_->publish(slot, meta, info.width, info.height, info.originX,
                    info.originY, opaque ? info.payloadBytes : 0, activeBytes);
  const double writeMs = writing.ms();
  meter_.addBusy(writeMs);
  Meter::DispatchScope::copied(Meter::CopyTo::Ring, activeBytes, writeMs);
}

void Publisher::addRecordTap(uintptr_t token, RecordTap tap, std::function<void(Publisher &)> moved) {
  std::scoped_lock lock(tapMutex_);
  taps_.push_back({token, std::move(tap), std::move(moved)});
  hasTaps_.store(true, std::memory_order_release);
}

void Publisher::removeRecordTap(uintptr_t token) {
  std::scoped_lock lock(tapMutex_);
  for (auto it = taps_.begin(); it != taps_.end();) {
    if (it->token == token)
      it = taps_.erase(it);
    else
      ++it;
  }
  if (taps_.empty())
    hasTaps_.store(false, std::memory_order_release);
}

void Publisher::moveRecordTaps(Publisher &next) {
  std::scoped_lock lock(tapMutex_, next.tapMutex_);
  for (auto &tap : taps_) {
    if (tap.moved)
      tap.moved(next);
    next.taps_.push_back(std::move(tap));
  }
  taps_.clear();
  hasTaps_.store(false, std::memory_order_release);
  next.hasTaps_.store(!next.taps_.empty(), std::memory_order_release);
}

uint32_t Publisher::connect(double hz) {
  if (hz > NO_RING && !segment_)
    throw std::invalid_argument("pipe " + spec_.id + " has no ring to read");
  const auto held = rates_.insert(hz);
  ringHz_.store(*rates_.rbegin(), std::memory_order_release);
  const uint32_t n = refcount_.fetch_add(1, std::memory_order_acq_rel) + 1;
  if (n == 1 && gate_) {
    try {
      gate_(true);
    } catch (...) {
      rates_.erase(held);
      ringHz_.store(0, std::memory_order_release);
      refcount_.fetch_sub(1, std::memory_order_acq_rel);
      throw;
    }
  }
  return n;
}

uint32_t Publisher::disconnect(double hz) {
  const auto held = rates_.find(hz);
  if (held == rates_.end()) {
    std::ostringstream message;
    message << "pipe " << spec_.id << " has no consumer at " << hz << " Hz to disconnect";
    throw std::invalid_argument(message.str());
  }
  rates_.erase(held);
  ringHz_.store(rates_.empty() ? 0 : *rates_.rbegin(), std::memory_order_release);
  const uint32_t next = refcount_.fetch_sub(1, std::memory_order_acq_rel) - 1;
  if (next == 0 && gate_)
    gate_(false); // →0 edge: park the converter
  return next;
}

void Publisher::setConsumerGate(ConsumerGate gate) {
  gate_ = std::move(gate);
  // Reconcile: a consumer may have connected before the gate was registered.
  if (gate_)
    gate_(refcount_.load(std::memory_order_acquire) > 0);
}

void Publisher::close() {
  closed_.store(true, std::memory_order_release);
  if (segment_)
    segment_->setState(ShmRing::PipeState::CLOSED); // release-ordered signal
}

void Publisher::quiesceConsumers() {
  if (gate_)
    gate_(false);
}

Meter::Snapshot Publisher::probe() const { return meter_.probe(Arv::steadyNowMs()); }

// ---- SyntheticProducer (test driver — offers on its own thread) -----------

SyntheticProducer::SyntheticProducer(PipeSpec spec, double fps, uint8_t seed)
    : spec_(std::move(spec)), fps_(fps > 0 ? fps : 60.0), seed_(seed) {}

SyntheticProducer::~SyntheticProducer() { stop(); }

void SyntheticProducer::start(FrameSink &sink) {
  if (thread_.joinable())
    return;
  stop_.store(false, std::memory_order_release);
  thread_ = std::thread([this, &sink] {
    set_thread_name(spec_.id.c_str());
    std::vector<uint8_t> buf(spec_.bytesPerFrame);
    const auto period = std::chrono::duration<double, std::milli>(1000.0 / fps_);
    const FrameInfo info{spec_.width, spec_.height, spec_.channels,
                         spec_.width * spec_.channels, spec_.bytesPerFrame};
    for (uint64_t i = 0; !stop_.load(std::memory_order_acquire); ++i) {
      std::memset(buf.data(), static_cast<int>((seed_ + i) & 0xff), buf.size());
      ShmRing::FrameMeta meta;
      meta.tCapture = static_cast<double>(i);
      sink.offer(buf.data(), info, meta);
      std::this_thread::sleep_for(period);
      // A stall injection lengthens the gap before the NEXT offer.
      const double stall = stallMs_.exchange(0, std::memory_order_acq_rel);
      if (stall > 0)
        std::this_thread::sleep_for(
            std::chrono::duration<double, std::milli>(stall));
    }
  });
}

void SyntheticProducer::stop() {
  stop_.store(true, std::memory_order_release);
  if (thread_.joinable())
    thread_.join();
}

// ---- Broker (PipeHub) -----------------------------------------------------

PipeHub &PipeHub::instance() {
  // Cleanup is ordered by the environment hook. Fast process exits skip it.
  static auto *hub = new PipeHub;
  return *hub;
}

uint32_t PipeHub::advertise(const void *owner, const PipeSpec &spec) {
  std::lock_guard<std::mutex> lock(m_);
  if (auto it = pipes_.find(spec.id); it != pipes_.end()) {
    if (!it->second.owner)
      throw std::invalid_argument("pipe " + spec.id + " is a graph node's output");
    if (it->second.publisher->spec() != withCapacityDefaults(spec))
      throw std::runtime_error("pipe " + spec.id +
                               " is already advertised with a different spec");
    return it->second.publisher->epoch();
  }
  // First advertise, or reuse after a drop: bump the per-id epoch → new segment
  // name, so a stale consumer on the old segment sees CLOSED (never binds the
  // reused id). `epochs_` persists across drop.
  const uint32_t epoch = ++epochs_[spec.id];
  PipeEntry entry;
  entry.owner = owner;
  entry.publisher = std::make_shared<Publisher>(spec, epoch);
  pipes_.emplace(spec.id, std::move(entry));
  return epoch;
}

Publisher::Ptr PipeHub::create(const PipeSpec &spec) {
  std::scoped_lock lock(m_);
  if (const auto it = pipes_.find(spec.id); it != pipes_.end() && it->second.owner)
    throw std::invalid_argument("pipe " + spec.id + " is already advertised");
  return std::make_shared<Publisher>(spec, ++epochs_[spec.id]);
}

void PipeHub::install(const Publisher::Ptr &publisher) {
  std::scoped_lock lock(m_);
  pipes_[publisher->spec().id].publisher = publisher;
}

void PipeHub::withdraw(const Publisher::Ptr &publisher) {
  std::scoped_lock lock(m_);
  if (const auto it = pipes_.find(publisher->spec().id);
      it != pipes_.end() && it->second.publisher == publisher)
    pipes_.erase(it);
}

void PipeHub::shutdown(const void *owner) {
  std::vector<std::string> ids;
  {
    std::scoped_lock lock(m_);
    for (const auto &[id, entry] : pipes_)
      if (entry.owner == owner)
        ids.push_back(id);
  }
  for (const auto &id : ids)
    drop(id);
}

std::vector<PipeHub::ListEntry> PipeHub::list() {
  std::lock_guard<std::mutex> lock(m_);
  std::vector<ListEntry> out;
  out.reserve(pipes_.size());
  for (auto &kv : pipes_) {
    auto &p = *kv.second.publisher;
    out.push_back({kv.first, p.spec(), p.epoch(), p.consumers(), p.isClosed(),
                   p.bytesTotal()});
  }
  return out;
}

uint32_t PipeHub::disconnect(const std::string &id,
                             std::optional<uint32_t> epoch, double hz) {
  Publisher *pub = nullptr;
  {
    std::lock_guard<std::mutex> lock(m_);
    auto it = pipes_.find(id);
    if (it == pipes_.end())
      return 0;
    pub = it->second.publisher.get();
    if (epoch && *epoch != pub->epoch())
      return 0;
  }
  // The consumer gate fires outside the hub lock; hub mutation is NAPI-thread.
  return pub->disconnect(hz);
}

Publisher &PipeHub::publisher(const std::string &id) {
  std::lock_guard<std::mutex> lock(m_);
  auto it = pipes_.find(id);
  if (it == pipes_.end())
    throw std::runtime_error("unknown pipe id: " + id);
  return *it->second.publisher;
}

Publisher::Ptr PipeHub::shared(const std::string &id) {
  std::lock_guard<std::mutex> lock(m_);
  auto it = pipes_.find(id);
  return it == pipes_.end() ? nullptr : it->second.publisher;
}

void PipeHub::setConsumerGate(const std::string &id, ConsumerGate gate) {
  Publisher *pub = nullptr;
  {
    std::lock_guard<std::mutex> lock(m_);
    auto it = pipes_.find(id);
    if (it == pipes_.end())
      throw std::runtime_error("unknown pipe id: " + id);
    pub = it->second.publisher.get();
  }
  // The gate subscribes to a stream, so it fires outside the hub lock.
  pub->setConsumerGate(std::move(gate));
}

void PipeHub::attachSynthetic(const std::string &id, double fps, uint8_t seed) {
  std::lock_guard<std::mutex> lock(m_);
  auto it = pipes_.find(id);
  if (it == pipes_.end())
    throw std::runtime_error("unknown pipe id: " + id);
  if (it->second.producer)
    return;
  it->second.producer =
      std::make_unique<SyntheticProducer>(it->second.publisher->spec(), fps, seed);
  it->second.producer->start(*it->second.publisher);
}

void PipeHub::injectStall(const std::string &id, double ms) {
  std::lock_guard<std::mutex> lock(m_);
  auto it = pipes_.find(id);
  if (it != pipes_.end() && it->second.producer)
    it->second.producer->injectStall(ms);
}

void PipeHub::drop(const std::string &id) {
  std::unique_ptr<PipeEntry> entry;
  {
    std::lock_guard<std::mutex> lock(m_);
    auto it = pipes_.find(id);
    if (it == pipes_.end())
      return;
    if (!it->second.owner)
      throw std::invalid_argument("pipe " + id + " is a graph node's output");
    entry = std::make_unique<PipeEntry>(std::move(it->second));
    pipes_.erase(it);
  }
  // A producer holds the publisher's sink: it stops before the publisher goes.
  if (entry->publisher)
    entry->publisher->quiesceConsumers();
  // Tear down producer first (stops offering), then publisher (unmaps/unlinks).
  if (entry->producer)
    entry->producer->stop();
  if (entry->publisher)
    entry->publisher->close();
}

} // namespace Pipe
