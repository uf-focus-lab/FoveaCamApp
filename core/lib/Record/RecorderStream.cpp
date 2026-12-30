// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// See RecorderStream.h for the design (threads, drop contract, trusted-time
// mapping, lifecycle). This TU implements:
//   - the producer-thread tap body (keeps the producer's shared frame, or
//     copies once into a pooled slot; bounded drop-oldest window per stream,
//     never blocks the producer);
//   - the writer thread (sole McapWriter + ThreadMeter owner): lazy channel
//     registration on first frame (exactly the JS worker's `registered` set),
//     frame/telemetry/data writes, notice publication, R-1 finalize drain;
//   - the NAPI-thread lifecycle edges (add/remove stream taps, finalize
//     phase 1, abort) with all Publisher-registry access NAPI-serialized.

#include "Record/RecorderStream.h"

#include <cstdio>
#include <cstring>
#include <utility>

#include <Aravis/ClockCalibration.h> // Arv::steadyNowNs — THE host time authority
#include <utils/debug.h>
#include <utils/thread.h>

namespace Record {

namespace {
constexpr std::chrono::seconds DRAIN_TIMEOUT{2};

// The producer's queue as it stands: the one a compressor opened last.
std::shared_ptr<Pipe::Backlog> backlogOf(const std::string &pipeId) {
  const auto pub = Pipe::PipeHub::instance().shared(pipeId);
  return pub ? pub->backlog() : nullptr;
}
} // namespace

RecorderStream::RecorderStream(RecorderConfig cfg)
    : cfg_(std::move(cfg)), writer_(cfg_.chunkBytes),
      meter_(cfg_.id.empty() ? "recorder" : cfg_.id, {"frame"}, {"written"},
             Arv::steadyNowMs()) {
  // Pre-spawn container setup on the constructing (NAPI) thread — the writer
  // thread does not exist yet, so this is the only writer_ touch off-thread.
  writer_.open(cfg_.filePath, cfg_.profile, cfg_.library);
  writer_.addMetadata(cfg_.sessionMetaName, cfg_.session);
  if (cfg_.hasCameraMatrix)
    writer_.addMetadata(cfg_.wideCameraMetaName, cfg_.cameraMatrix);
  // The telemetry channel exists on every container, registered up front
  // (schema id 1 / channel id 0 — the JS worker's exact order).
  const uint16_t telSchema = writer_.registerSchema(
      cfg_.telemetrySchemaName, cfg_.schemaEncoding,
      reinterpret_cast<const uint8_t *>(cfg_.telemetrySchemaData.data()),
      cfg_.telemetrySchemaData.size());
  telemetryChannelId_ = writer_.registerChannel(
      telSchema, cfg_.telemetryTopic, cfg_.telemetryEncoding, {});
  if (const auto &e = cfg_.exposures)
    join_ = std::make_unique<ExposureJoin>(
        std::array{!e->streams[0].empty(), !e->streams[1].empty()}, e->namedVisits,
        ExposureJoin::Out{
            .post = [this](std::string json) { postData(cfg_.exposures->topic, json); },
            .calibration =
                [this](const std::string &id) {
                  const auto known = calibrations_.find(id);
                  if (known == calibrations_.end()) {
                    exposureNotes_.push_back("Calibration " + id + " of the exposure records is unknown");
                  } else if (!known->second.empty()) {
                    addDataStream(cfg_.exposures->calibrationTopic);
                    postData(cfg_.exposures->calibrationTopic, known->second);
                  }
                },
            .slip = [this](std::string detail) { exposureNotes_.push_back("Exposure pairing " + detail); },
        });
  thread_ = std::thread([this] { writerMain(); });
}

RecorderStream::~RecorderStream() {
  // Abort-shape if never finalized. NAPI thread / env teardown — no NAPI
  // handles are touched here (plain thread join + fd close).
  abort();
  if (thread_.joinable())
    thread_.join();
}

// ---- stream churn (NAPI thread) --------------------------------------------

void RecorderStream::addStream(const std::string &name,
                               const std::string &pipeId,
                               const MetaMap &metadata, bool wantsExtras) {
  Stream *s = nullptr;
  {
    std::scoped_lock lock(m_);
    if (finalizing_)
      throw std::runtime_error("recorder addStream after finalize: " + name);
    auto it = streams_.find(name);
    if (it != streams_.end()) {
      if (it->second->live)
        throw std::runtime_error("recorder stream already live: " + name);
      // Re-add an ended name: the channel + write sequence CONTINUE (JS
      // parity); refresh the tap identity fields.
      s = it->second.get();
      s->pipeId = pipeId;
      s->metadata = metadata;
      s->wantsExtras = wantsExtras;
      s->live = true;
      s->cut = 0;
    } else {
      auto owned = std::make_unique<Stream>();
      owned->name = name;
      owned->pipeId = pipeId;
      owned->metadata = metadata;
      owned->wantsExtras = wantsExtras;
      owned->live = true;
      for (int eye = 0; cfg_.exposures && eye < 2; eye++)
        if (cfg_.exposures->streams[eye] == name)
          owned->eye = eye;
      s = owned.get();
      streams_[name] = std::move(owned);
    }
  }
  // Resolve the publisher + attach the tap (NAPI thread — serialized with
  // advertise/drop). An unknown pipe throws; roll the live flag back.
  try {
    const auto pub = Pipe::PipeHub::instance().publisher(pipeId);
    pub->addRecordTap(reinterpret_cast<uintptr_t>(s),
                      [this, s](const void *data, const Pipe::FrameInfo &info,
                                const ShmRing::FrameMeta &meta,
                                const Pipe::ShareFrame &share) {
                        ingest(*s, data, info, meta, share);
                      },
                      [this, s](Pipe::Publisher &next) { moved(*s, next); });
  } catch (...) {
    std::scoped_lock lock(m_);
    s->live = false;
    throw std::runtime_error("recorder addStream: unknown pipe " + pipeId);
  }
  s->tapped = true;
  std::scoped_lock lock(m_);
  s->backlog = backlogOf(pipeId);
  s->lastSeq = s->backlog ? s->backlog->newest() : 0;
}

void RecorderStream::detachTap(Stream &s) {
  if (!std::exchange(s.tapped, false))
    return;
  // The publisher may already be gone (pipe dropped) — then its tap vector
  // died with it and there is nothing to remove.
  try {
    Pipe::PipeHub::instance()
        .publisher(s.pipeId)
        ->removeRecordTap(reinterpret_cast<uintptr_t>(&s));
  } catch (...) {
  }
}

void RecorderStream::detachAllTaps() {
  std::vector<Stream *> all;
  {
    std::scoped_lock lock(m_);
    for (auto &[name, s] : streams_) {
      end(*s);
      all.push_back(s.get());
    }
  }
  for (Stream *s : all)
    detachTap(*s);
}

// Close the stream's count: what its producer still holds is a named drop.
void RecorderStream::end(Stream &s) {
  if (std::exchange(s.held, false))
    s.backlog->release();
  if (!std::exchange(s.live, false) || !s.backlog)
    return;
  if (!s.cut)
    s.cut = s.backlog->newest();
  if (s.cut <= s.lastSeq)
    return;
  const uint64_t lost = s.cut - s.lastSeq;
  s.ingested.fetch_add(lost, std::memory_order_relaxed);
  s.dropped.fetch_add(lost, std::memory_order_relaxed);
  s.droppedUpstream.fetch_add(lost, std::memory_order_relaxed);
}

// The node behind the stream was replaced: what the old one still held is a
// named drop, and frames it already gave are not taken again from the new one.
void RecorderStream::moved(Stream &s, Pipe::Publisher &next) {
  std::scoped_lock lock(m_);
  if (!s.live)
    return;
  end(s);
  if (finalizing_)
    return;
  s.live = true;
  s.cut = 0;
  s.resumeAfter = s.lastDeviceTimestamp;
  s.backlog = next.backlog();
  s.lastSeq = s.backlog ? s.backlog->newest() : 0;
}

bool RecorderStream::admits(const Stream &s, const Pipe::FrameInfo &info) const {
  return s.live && !failure_ && (!finalizing_ || (info.seq && info.seq <= s.cut));
}

void RecorderStream::removeStream(const std::string &name) {
  Stream *s = nullptr;
  {
    std::scoped_lock lock(m_);
    auto it = streams_.find(name);
    if (it == streams_.end() || !it->second->live)
      return;
    s = it->second.get();
    s->backlog = backlogOf(s->pipeId);
    end(*s);
  }
  // Frames already queued still write (the channel stays registered); the tap
  // detach below returns only after no in-flight ingest remains, so the caller
  // may release the pipe connection immediately after.
  detachTap(*s);
}

// ---- data channels + telemetry (NAPI thread) --------------------------------

void RecorderStream::addDataStream(const std::string &name) {
  std::scoped_lock lock(m_);
  if (finalizing_)
    throw std::runtime_error("recorder addDataStream after finalize: " + name);
  if (dataLive_[name])
    return; // one channel per name
  dataLive_[name] = true;
  if (dataSeq_.find(name) == dataSeq_.end())
    dataSeq_[name] = 0;
  // Register on the writer thread (FIFO order precedes any of its docs); the
  // channel appears in the container/summary even with zero messages.
  Item item;
  item.kind = ItemKind::DataChannel;
  item.text = name;
  queue_.push_back(std::move(item));
  cv_.notify_one();
}

void RecorderStream::removeDataStream(const std::string &name) {
  std::scoped_lock lock(m_);
  auto it = dataLive_.find(name);
  if (it != dataLive_.end())
    it->second = false; // channel stays; later postData is dropped
}

void RecorderStream::postData(const std::string &name,
                              const std::string &payloadJson) {
  std::scoped_lock lock(m_);
  if (finalizing_)
    return;
  auto it = dataLive_.find(name);
  if (it == dataLive_.end() || !it->second)
    return; // never added / removed — silently dropped (JS parity)
  Item item;
  item.kind = ItemKind::Data;
  item.text = payloadJson;
  item.seq = dataSeq_[name]++;
  item.logTimeNs = Arv::steadyNowNs(); // axis time at receipt (JS parity)
  // Reuse `stream`-less routing: carry the channel name via a second field.
  item.payload.assign(name.begin(), name.end());
  queue_.push_back(std::move(item));
  cv_.notify_one();
}

// ---- exposures ---------------------------------------------------------------

std::shared_ptr<PortPipe::InPort> RecorderStream::exposuresIn() {
  if (!cfg_.exposures)
    return nullptr;
  auto weak = weak_from_this();
  return PortPipe::makeInPort<Motion::ExposureRecordPtr>(
      cfg_.id, "exposures", Motion::RECORD_TAG, [weak](const Motion::ExposureRecordPtr &record) {
        if (const auto self = weak.lock())
          self->addExposure(record);
      });
}

void RecorderStream::nameVisit(uint32_t visitId, std::string target) {
  std::scoped_lock lock(joinM_);
  if (join_)
    join_->nameVisit(visitId, std::move(target));
}

void RecorderStream::setCalibration(const std::string &id, std::string json) {
  std::scoped_lock lock(joinM_);
  calibrations_[id] = std::move(json);
}

void RecorderStream::addExposure(const ExposureJoin::Exposure &record) {
  constexpr int64_t FLUSH_NS = 250'000'000;
  std::scoped_lock lock(joinM_);
  if (!join_)
    return;
  if (record->unrecorded)
    unrecorded_++;
  const int64_t now = Arv::steadyNowNs();
  join_->addExposure(record, now);
  if (now - flushedNs_ < FLUSH_NS)
    return;
  flushedNs_ = now;
  join_->flush(now, false);
}

void RecorderStream::finishExposures() {
  std::scoped_lock lock(joinM_);
  if (join_)
    join_->flush(Arv::steadyNowNs(), true);
  join_.reset();
}

std::vector<std::string> RecorderStream::takeExposureNotes() {
  std::scoped_lock lock(joinM_);
  return std::exchange(exposureNotes_, {});
}

void RecorderStream::appendTelemetry(uint32_t seq, int64_t logTimeNs,
                                     const std::string &payloadJson) {
  std::scoped_lock lock(m_);
  if (finalizing_)
    return; // best-effort: a late reply degrades to a frame without extras
  Item item;
  item.kind = ItemKind::Telemetry;
  item.text = payloadJson;
  item.seq = seq;
  item.logTimeNs = logTimeNs; // the OWNING frame's container-axis time
  queue_.push_back(std::move(item));
  cv_.notify_one();
}

// ---- the producer-thread tap body -------------------------------------------

void RecorderStream::ingest(Stream &s, const void *data,
                            const Pipe::FrameInfo &info,
                            const ShmRing::FrameMeta &meta,
                            const Pipe::ShareFrame &share) {
  const size_t elemBytes = info.bytesPerElement ? info.bytesPerElement : 1;
  const bool opaque = info.payloadBytes > 0;
  const size_t rowBytes =
      static_cast<size_t>(info.width) * info.channels * elemBytes;
  const size_t activeBytes =
      opaque ? info.payloadBytes : rowBytes * info.height;
  // logTime = the container AXIS: the host time the frame left the camera, so
  // time queued on the way here does not shift it; tNs = the frame's TRUSTED
  // device time when the source stamps it (forwarded verbatim), else the axis.
  const int64_t logTimeNs = meta.arrivalNs ? meta.arrivalNs : Arv::steadyNowNs();
  const int64_t tNs = meta.deviceTimestamp
                          ? static_cast<int64_t>(meta.deviceTimestamp)
                          : logTimeNs;

  std::vector<uint8_t> buf;
  {
    std::scoped_lock lock(m_);
    if (!admits(s, info) || (meta.deviceTimestamp && meta.deviceTimestamp <= s.resumeAfter))
      return; // not part of the recording, never counted
    s.resumeAfter = 0;
    s.lastSeq = info.seq;
    s.lastDeviceTimestamp = meta.deviceTimestamp;
    s.ingested.fetch_add(1 + info.droppedBefore, std::memory_order_relaxed);
    s.dropped.fetch_add(info.droppedBefore, std::memory_order_relaxed);
    s.droppedUpstream.fetch_add(info.droppedBefore, std::memory_order_relaxed);
    if (s.pending >= cfg_.maxQueued) {
      // Bounded window: shed the OLDEST queued frame of THIS stream
      // (drop-oldest — newest data wins). Attribution: writer mid-encode →
      // queue-caused; writer idle between items → the burst outran the drain.
      for (auto it = queue_.begin(); it != queue_.end(); ++it) {
        if (it->kind == ItemKind::Frame && it->stream == &s) {
          recycle(s, std::move(it->payload));
          queue_.erase(it);
          --s.pending;
          s.dropped.fetch_add(1, std::memory_order_relaxed);
          if (writerBusy_.load(std::memory_order_relaxed))
            s.droppedQueue.fetch_add(1, std::memory_order_relaxed);
          else
            s.droppedRing.fetch_add(1, std::memory_order_relaxed);
          break;
        }
      }
    }
    if (!share && !s.pool.empty()) {
      buf = std::move(s.pool.back());
      s.pool.pop_back();
    }
  }

  // Keep the producer's shared frame; without one, tight-pack the (possibly
  // strided) buffer, exactly the bytes the ring records.
  std::shared_ptr<const uint8_t> shared;
  if (share) {
    shared = share();
  } else {
    const Meter::Stopwatch copying;
    buf.resize(activeBytes);
    const auto *src = static_cast<const uint8_t *>(data);
    if (opaque) {
      std::memcpy(buf.data(), src, activeBytes);
    } else {
      const size_t stride = info.stride ? info.stride : rowBytes;
      for (uint32_t y = 0; y < info.height; ++y)
        std::memcpy(buf.data() + static_cast<size_t>(y) * rowBytes,
                    src + static_cast<size_t>(y) * stride, rowBytes);
    }
    Meter::DispatchScope::copied(Meter::CopyTo::Record, activeBytes, copying.ms());
    Meter::DispatchScope::handed();
  }

  {
    std::scoped_lock lock(m_);
    if (!admits(s, info)) {
      // Lost the race against finalize/remove after admission — account it so
      // written + dropped == ingested stays exact.
      s.dropped.fetch_add(1, std::memory_order_relaxed);
      s.droppedQueue.fetch_add(1, std::memory_order_relaxed);
      recycle(s, std::move(buf));
      return;
    }
    Item item;
    item.kind = ItemKind::Frame;
    item.stream = &s;
    item.shared = std::move(shared);
    item.payload = std::move(buf);
    item.bytes = activeBytes;
    item.logTimeNs = logTimeNs;
    item.tNs = tNs;
    queue_.push_back(std::move(item));
    ++s.pending;
  }
  cv_.notify_one();
}

void RecorderStream::recycle(Stream &s, std::vector<uint8_t> &&buffer) {
  if (buffer.capacity() && s.pool.size() < cfg_.maxQueued + 1)
    s.pool.push_back(std::move(buffer));
}

// ---- the writer thread -------------------------------------------------------

void RecorderStream::registerFrameChannel(Stream &s) {
  // One raw_frame schema PER frame channel (the JS worker registered a fresh
  // schema in each registerFrameChannel — id parity preserved).
  const uint16_t schemaId = writer_.registerSchema(
      cfg_.rawFrameSchemaName, cfg_.schemaEncoding,
      reinterpret_cast<const uint8_t *>(cfg_.rawFrameSchemaData.data()),
      cfg_.rawFrameSchemaData.size());
  s.channelId = writer_.registerChannel(schemaId, s.name, cfg_.rawFrameEncoding,
                                        s.metadata);
  s.registered = true;
}

void RecorderStream::writeItem(Item &item) {
  switch (item.kind) {
  case ItemKind::Frame: {
    Stream &s = *item.stream;
    if (!s.registered)
      registerFrameChannel(s);
    const uint32_t seq = s.writeSeq++;
    const int64_t t = Arv::steadyNowMs();
    meter_.ingest("frame", t);
    meter_.begin(t);
    writer_.addMessage(s.channelId, seq,
                       static_cast<uint64_t>(item.logTimeNs),
                       static_cast<uint64_t>(item.logTimeNs),
                       item.shared ? item.shared.get() : item.payload.data(), item.bytes);
    meter_.end(Arv::steadyNowMs());
    meter_.emit("written", Arv::steadyNowMs());
    s.written.fetch_add(1, std::memory_order_relaxed);
    s.bytes.fetch_add(item.bytes, std::memory_order_relaxed);
    if (s.eye >= 0) {
      std::scoped_lock lock(joinM_);
      if (join_)
        join_->addFrame(s.eye, {seq, item.logTimeNs, item.tNs}, Arv::steadyNowNs());
    }
    if (s.wantsExtras) {
      std::scoped_lock lock(noticeM_);
      if (notices_.size() >= kNoticeCap)
        notices_.pop_front(); // best-effort by contract (extras may be lost)
      notices_.push_back(FrameNotice{s.name, seq, item.logTimeNs, item.tNs});
    }
    break;
  }
  case ItemKind::Telemetry: {
    writer_.addMessage(telemetryChannelId_, item.seq,
                       static_cast<uint64_t>(item.logTimeNs),
                       static_cast<uint64_t>(item.logTimeNs),
                       reinterpret_cast<const uint8_t *>(item.text.data()),
                       item.text.size());
    break;
  }
  case ItemKind::DataChannel: {
    if (dataChannelId_.find(item.text) != dataChannelId_.end())
      break; // channel already in the container (re-add across churn)
    const uint16_t schemaId = writer_.registerSchema(
        cfg_.descriptorSchemaName, cfg_.schemaEncoding,
        reinterpret_cast<const uint8_t *>(cfg_.descriptorSchemaData.data()),
        cfg_.descriptorSchemaData.size());
    dataChannelId_[item.text] = writer_.registerChannel(
        schemaId, item.text, cfg_.descriptorEncoding, {});
    break;
  }
  case ItemKind::Data: {
    const std::string name(item.payload.begin(), item.payload.end());
    auto it = dataChannelId_.find(name);
    if (it == dataChannelId_.end())
      break; // defensive — the DataChannel item always precedes (FIFO)
    writer_.addMessage(it->second, item.seq,
                       static_cast<uint64_t>(item.logTimeNs),
                       static_cast<uint64_t>(item.logTimeNs),
                       reinterpret_cast<const uint8_t *>(item.text.data()),
                       item.text.size());
    break;
  }
  case ItemKind::Finalize:
    break; // handled by the caller
  }
}

void RecorderStream::writerMain() {
  set_thread_name("RecorderStream");
  for (;;) {
    Item item;
    {
      std::unique_lock lk(m_);
      writerBusy_.store(false, std::memory_order_relaxed);
      cv_.wait(lk, [&] {
        return abortRequested_.load(std::memory_order_acquire) ||
               !queue_.empty();
      });
      if (abortRequested_.load(std::memory_order_acquire))
        break;
      item = std::move(queue_.front());
      queue_.pop_front();
      if (item.kind == ItemKind::Frame)
        --item.stream->pending;
      writerBusy_.store(true, std::memory_order_relaxed);
    }
    if (item.kind == ItemKind::Finalize) {
      // R-1 drain complete (taps were detached before the marker was enqueued,
      // so everything ahead of it was the snapshot). Write the closing
      // metadata + summary/footer.
      FinalizeResult result;
      try {
        char buf[32];
        std::snprintf(buf, sizeof(buf), "%g", item.durationSec);
        writer_.addMetadata(cfg_.finalizeMetaName, {{"durationSec", buf},
                                                    {"exposureRecordsDropped", std::to_string(exposureRecordsDropped_)},
                                                    {"unrecordedExposures", std::to_string(unrecorded_)}});
        result.stats = writer_.end();
      } catch (const std::exception &e) {
        fail(e.what());
        writer_.abort();
        result = {Outcome::Failed, e.what(), writer_.stats()};
      }
      std::scoped_lock lock(doneM_);
      result_ = std::move(result);
      done_ = true;
      doneCv_.notify_all();
      return;
    }
    try {
      writeItem(item);
    } catch (const std::exception &e) {
      if (item.kind == ItemKind::Frame) {
        item.stream->dropped.fetch_add(1, std::memory_order_relaxed);
        item.stream->droppedQueue.fetch_add(1, std::memory_order_relaxed);
      }
      fail(e.what());
      break;
    }
    if (item.kind == ItemKind::Frame) {
      // Recycle the slot buffer (bounded pool — no per-frame allocation at
      // steady state; SHM-consumer-reuse-buffer discipline).
      std::scoped_lock lock(m_);
      recycle(*item.stream, std::move(item.payload));
    }
  }
  // Abort or write failure: crash-shape file.
  writer_.abort();
  FinalizeResult result{Outcome::Truncated, {}, writer_.stats()};
  if (auto reason = failure()) {
    result.outcome = Outcome::Failed;
    result.reason = *reason;
  }
  std::scoped_lock lock(doneM_);
  result_ = std::move(result);
  done_ = true;
  doneCv_.notify_all();
}

// A write failure is unrecoverable for this container: stop admitting, account
// the frames still queued as drops, and leave the reason for the host.
void RecorderStream::fail(const std::string &reason) {
  ERROR("RecorderStream write failed: %s", reason.c_str());
  std::scoped_lock lock(m_);
  if (!failure_)
    failure_ = reason;
  finalizing_ = true;
  for (auto &item : queue_)
    if (item.kind == ItemKind::Frame) {
      item.stream->dropped.fetch_add(1, std::memory_order_relaxed);
      item.stream->droppedQueue.fetch_add(1, std::memory_order_relaxed);
      --item.stream->pending;
    }
  queue_.clear();
}

// ---- finalize / abort --------------------------------------------------------

void RecorderStream::beginFinalize(double durationSec, uint64_t exposureRecordsDropped) {
  std::vector<Stream *> ended;
  {
    std::scoped_lock lock(m_);
    if (finalizing_ && !failure_)
      return;
    if (!finalizing_) {
      draining_ = durationSec;
      exposureRecordsDropped_ = exposureRecordsDropped;
    }
    finalizing_ = true;
    for (auto &[name, s] : streams_) {
      if (!s->live)
        continue;
      s->backlog = backlogOf(s->pipeId);
      if (s->backlog && !failure_) {
        s->cut = s->backlog->hold();
        s->held = true;
      } else {
        end(*s);
        ended.push_back(s.get());
      }
    }
  }
  for (Stream *s : ended)
    detachTap(*s);
}

void RecorderStream::drainProducers() {
  std::vector<std::pair<std::shared_ptr<Pipe::Backlog>, uint64_t>> queues;
  std::optional<double> durationSec;
  {
    std::scoped_lock lock(m_);
    durationSec = std::exchange(draining_, std::nullopt);
    if (!durationSec)
      return;
    for (auto &[name, s] : streams_)
      if (s->live)
        queues.emplace_back(s->backlog, s->cut);
  }
  const auto until = std::chrono::steady_clock::now() + DRAIN_TIMEOUT;
  for (auto &[backlog, cut] : queues)
    backlog->settled(cut, until);
  {
    std::scoped_lock lock(m_);
    for (auto &[name, s] : streams_)
      end(*s);
    Item item;
    item.kind = ItemKind::Finalize;
    item.durationSec = *durationSec;
    queue_.push_back(std::move(item));
  }
  cv_.notify_one();
}

FinalizeResult RecorderStream::waitFinalize() {
  drainProducers();
  std::unique_lock lk(doneM_);
  doneCv_.wait(lk, [&] { return done_; });
  return result_;
}

bool RecorderStream::writerDone() {
  std::scoped_lock lock(doneM_);
  return done_;
}

std::optional<std::string> RecorderStream::failure() const {
  std::scoped_lock lock(m_);
  return failure_;
}

void RecorderStream::abort() {
  {
    std::scoped_lock lock(m_);
    finalizing_ = true;
  }
  detachAllTaps();
  abortRequested_.store(true, std::memory_order_release);
  cv_.notify_all();
}

// ---- probes -------------------------------------------------------------------

std::vector<FrameNotice> RecorderStream::takeNotices() {
  std::scoped_lock lock(noticeM_);
  std::vector<FrameNotice> out(notices_.begin(), notices_.end());
  notices_.clear();
  return out;
}

std::map<std::string, StreamCounters> RecorderStream::stats() const {
  std::map<std::string, StreamCounters> out;
  std::scoped_lock lock(m_);
  for (const auto &[name, s] : streams_) {
    StreamCounters c;
    c.ingested = s->ingested.load(std::memory_order_relaxed);
    c.dropped = s->dropped.load(std::memory_order_relaxed);
    c.droppedQueue = s->droppedQueue.load(std::memory_order_relaxed);
    c.droppedRing = s->droppedRing.load(std::memory_order_relaxed);
    c.droppedUpstream = s->droppedUpstream.load(std::memory_order_relaxed);
    c.written = s->written.load(std::memory_order_relaxed);
    c.bytes = s->bytes.load(std::memory_order_relaxed);
    out[name] = c;
  }
  return out;
}

Meter::Snapshot RecorderStream::probe() const { return meter_.probe(Arv::steadyNowMs()); }

} // namespace Record
