// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

// The per-stream format converter thread: one thread per (camera × target
// format) runs the shared convertFrame OFF the capture thread and offers the
// converted bytes to C's pipe FrameSink; auto-parks when consumers drain.
// spec: docs/spec/orchestration/core-frame-bricks.md#converter

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <deque>
#include <functional>
#include <memory>
#include <mutex>

#include <opencv2/opencv.hpp>

#include <Pipe.h> // C's FrameSink/FrameInfo + ShmRing::FrameMeta (call across)
#include <ThreadMeter.h>
#include <Threading/FIFO.h>
#include <Threading/Leaky.h>
#include <Threading/exception.h>

#include <Iterator.h> // TransformStream, Subscriber

#include "ClockCalibration.h"
#include "Pixels.h"
#include "Frame.h"  // Arv::Frame, convertFrame, PixelFormat
#include "Stream.h" // Arv::Stream

namespace Arv {



// A frame every in-process consumer shares: it owns its pixels, they are
// read-only by type, and it lives as long as its slowest holder.
// spec: docs/spec/orchestration/core-frame-bricks.md#owned-frame
struct OwnedFrame : Shared<OwnedFrame> {
  using Shared<OwnedFrame>::create;
  using Ptr = std::shared_ptr<const OwnedFrame>;

  Pixels mat;
  PixelFormat format = RGBA8;
  uint64_t deviceTimestamp = 0;
  uint64_t systemTimestamp = 0;
  int64_t arrivalNs = 0;
  uint32_t exposureUs = 0;
  uint64_t exposureMidpoint() const { return exposureMidpointNs(deviceTimestamp, exposureUs); }
  // The producer's frame counter: a consumer meters the frames it never saw
  // from the gaps.
  uint64_t seq = 0;
  uint32_t originX = 0; // frame-bound crop origin, forwarded from ConvertedFrame
  uint32_t originY = 0;
  double upstreamMs = 0; // upstream processing ms so far (convert / convert+remap)

  uint32_t width() const { return static_cast<uint32_t>(mat.cols()); }
  uint32_t height() const { return static_cast<uint32_t>(mat.rows()); }
  uint32_t stride() const { return static_cast<uint32_t>(mat.step()); }
};

// What a producer dispatches. `mat` views the producer's REUSED buffer, valid
// ONLY during the synchronous dispatch; a consumer that keeps the frame takes
// `shared()`. spec: docs/spec/orchestration/core-frame-bricks.md#reuse-contract
struct ConvertedFrame : Shared<ConvertedFrame> {
  Pixels mat;
  PixelFormat format = RGBA8; // stamped so in-process taps carry the frame typing
  uint64_t deviceTimestamp = 0;
  uint64_t systemTimestamp = 0;
  int64_t arrivalNs = 0;
  uint32_t exposureUs = 0; // the source's exposure, 0 when unknown
  double convertMs = 0;
  uint64_t seq = 0; // counts this producer's frames from 1
  // Fovea crop origin in SOURCE coords, frame-bound (a JS rect echo races); 0/0
  // for full-frame. Flows through FrameInfo into the v4 slot header.
  uint32_t originX = 0;
  uint32_t originY = 0;

  /** The frame's one owned copy, made by the first consumer that asks and
   *  shared by the rest. Producer thread, during dispatch. */
  const OwnedFrame::Ptr &shared() const {
    if (!owned_) {
      auto of = OwnedFrame::create();
      const Meter::Stopwatch copying;
      of->mat = mat.clone();
      Meter::DispatchScope::copied(Meter::CopyTo::Tap, of->mat.bytes(), copying.ms());
      of->format = format;
      of->deviceTimestamp = deviceTimestamp;
      of->systemTimestamp = systemTimestamp;
      of->arrivalNs = arrivalNs;
      of->exposureUs = exposureUs;
      of->originX = originX;
      of->originY = originY;
      of->upstreamMs = convertMs;
      of->seq = seq;
      owned_ = std::move(of);
    }
    Meter::DispatchScope::handed();
    return owned_;
  }

  /** `shared()` as the pixel bytes a record tap keeps. */
  std::shared_ptr<const uint8_t> sharedBytes() const {
    const auto &frame = shared();
    return {frame, frame->mat.data()};
  }

private:
  mutable OwnedFrame::Ptr owned_;
};

// The transport of the brick→brick OwnedFrame handoff. Three implementations
// (selected per-chain via `ChannelKind`), presenting ONE producer/consumer
// surface so `TapPublisher` and `ChainedStreamOf` are transport-agnostic:
//   - LeakyTapChannel (default): latest-wins — a slow consumer sheds stale
//     frames; the transport for previews, fovea crops and trackers
//     (track the freshest). Skips are metered downstream via `OwnedFrame.seq`.
//   - FifoTapChannel{capacity}: bounded blocking queue — EVERY frame in order,
//     and a full queue BLOCKS the producer's synchronous dispatch. That
//     backpressure is the DESIGN for the undistort input: the source's own
//     camera input is latest-wins, so
//     sustained overload sheds at the camera→convert edge (metered as
//     converter drops) while convert→undistort stays complete and ordered.
//     Metered: exposes depth / windowed high-water / capacity for the
//     consumer brick's ThreadMeter.
//   - WindowTapChannel{capacity}: ordered, sheds its OLDEST frame when full and
//     never blocks: for a consumer that wants every frame of a producer that
//     must not wait (the compressor on a capture thread).
// All close from either end (producer death or downstream close); a full FIFO
// close wakes the blocked producer (EOS -> Unsubscribe) — FIFO.h notifies
// cond_r on close, and its push wait-loop rechecks `closed`.
class TapChannel {
public:
  using Ptr = std::shared_ptr<TapChannel>;
  virtual ~TapChannel() = default;
  // Producer side (source-brick dispatch thread). Throws Threading::EOS once
  // the channel is closed. A FIFO channel BLOCKS here while full (backpressure).
  virtual void write(const OwnedFrame::Ptr &frame) = 0;
  // Consumer side (chained-brick thread). Blocks for the next frame (wait);
  // sets `out` and returns true on a frame, false on a spurious wake with no
  // new frame (Leaky only — caller yields). Throws Threading::EOS on close.
  virtual bool poll(OwnedFrame::Ptr &out, bool wait) = 0;
  virtual void close() = 0;
  // A full channel blocks its writer.
  virtual bool blocks() const { return false; }
  // Queue metering — queues only (`metered()` is false for Leaky). `takeHighWater`
  // returns the peak occupancy since the previous call (windowed-max feed) and
  // resets the tracker; consumer-thread only.
  virtual bool metered() const { return false; }
  virtual uint32_t takeHighWater() { return 0; }
  virtual uint32_t capacity() const { return 0; }
};

class LeakyTapChannel : public TapChannel {
public:
  void write(const OwnedFrame::Ptr &frame) override {
    auto slot = frame;
    leaky_.write(slot);
  }
  bool poll(OwnedFrame::Ptr &out, bool wait) override {
    // `take` MOVES the slot out — this channel is single-consumer. A cursor +
    // `next` readout would pin the last frame in BOTH the slot and the cursor
    // until the next write, so an upstream stall would hold a full OwnedFrame
    // (deep-copied Mat, MBs) indefinitely. Latest-wins dedupe needs no cursor —
    // the slot is null after readout.
    return leaky_.take(out, wait);
  }
  void close() override { leaky_.close(); }

private:
  Threading::Leaky<const OwnedFrame> leaky_;
};

class FifoTapChannel : public TapChannel {
public:
  explicit FifoTapChannel(size_t capacity)
      : fifo_(capacity), capacity_(capacity) {}
  void write(const OwnedFrame::Ptr &frame) override {
    auto slot = frame;
    fifo_.write(slot); // BLOCKS while full (backpressure); throws EOS on close
  }
  bool poll(OwnedFrame::Ptr &out, bool /*wait*/) override {
    out = fifo_.read(); // blocks until a frame or EOS (never nullptr in-band)
    return out != nullptr;
  }
  void close() override { fifo_.close(); }
  bool blocks() const override { return true; }
  bool metered() const override { return true; }
  uint32_t takeHighWater() override {
    return static_cast<uint32_t>(fifo_.take_high_water());
  }
  uint32_t capacity() const override {
    return static_cast<uint32_t>(capacity_);
  }

private:
  Threading::FIFO<OwnedFrame::Ptr> fifo_;
  const size_t capacity_;
};

class WindowTapChannel : public TapChannel, public Pipe::Backlog {
public:
  explicit WindowTapChannel(size_t capacity) : capacity_(capacity) {}
  uint64_t newest() const override {
    std::scoped_lock lock(mutex_);
    return newest_;
  }
  bool settled(uint64_t seq, std::chrono::steady_clock::time_point until) override {
    std::unique_lock lock(mutex_);
    ++draining_;
    const bool done = finished_.wait_until(
        lock, until, [&] { return closed_ || finishedSeq_ >= seq; });
    --draining_;
    return done && finishedSeq_ >= seq;
  }
  // The reader is through with every frame up to `seq`.
  void finish(uint64_t seq) {
    {
      std::scoped_lock lock(mutex_);
      finishedSeq_ = seq;
    }
    finished_.notify_all();
  }
  void write(const OwnedFrame::Ptr &frame) override {
    {
      std::scoped_lock lock(mutex_);
      if (closed_)
        throw Threading::EOS();
      newest_ = frame->seq;
      if (frames_.size() == capacity_) {
        // The reader finds the gap in `seq`. A stop waits for what is queued,
        // so nothing newer may push it out.
        if (draining_)
          return;
        frames_.pop_front();
      }
      frames_.push_back(frame);
      highWater_ = std::max(highWater_, frames_.size());
    }
    arrived_.notify_one();
  }
  bool poll(OwnedFrame::Ptr &out, bool wait) override {
    std::unique_lock lock(mutex_);
    if (wait)
      arrived_.wait(lock, [&] { return closed_ || !frames_.empty(); });
    if (closed_)
      throw Threading::EOS();
    if (frames_.empty())
      return false;
    out = std::move(frames_.front());
    frames_.pop_front();
    return true;
  }
  void close() override {
    {
      std::scoped_lock lock(mutex_);
      closed_ = true;
      frames_.clear();
    }
    arrived_.notify_all();
    finished_.notify_all();
  }
  bool metered() const override { return true; }
  uint32_t takeHighWater() override {
    std::scoped_lock lock(mutex_);
    return static_cast<uint32_t>(std::exchange(highWater_, frames_.size()));
  }
  uint32_t capacity() const override { return static_cast<uint32_t>(capacity_); }

private:
  mutable std::mutex mutex_;
  std::condition_variable arrived_, finished_;
  std::deque<OwnedFrame::Ptr> frames_;
  uint64_t newest_ = 0, finishedSeq_ = 0;
  uint32_t draining_ = 0;
  size_t highWater_ = 0;
  bool closed_ = false;
  const size_t capacity_;
};

// Per-chain transport selector.
struct ChannelKind {
  enum Type { Leaky, Fifo } type = Leaky;
  size_t capacity = 0; // Fifo
  static ChannelKind leaky() { return {}; }
  static ChannelKind fifo(size_t cap) { return {Fifo, cap}; }
  TapChannel::Ptr make() const {
    if (type == Fifo)
      return std::static_pointer_cast<TapChannel>(
          std::make_shared<FifoTapChannel>(capacity));
    return std::static_pointer_cast<TapChannel>(
        std::make_shared<LeakyTapChannel>());
  }
};

// The in-process tap: a DIRECT synchronous-consume Subscriber on any
// ConvertedFrame producer that writes the frame's shared copy into a
// `TapChannel`. Its EXISTENCE is the demand signal (the Stream base parks a
// producer without subscribers) and `wanted` its rate. The channel is closeable
// from both ends: producer death closes it via onClose() (downstream sees EOS);
// downstream closing it ejects this publisher on the next push or blocked push.
class TapPublisher : public Subscriber<ConvertedFrame::Ptr> {
public:
  explicit TapPublisher(TapChannel::Ptr channel, std::function<double()> wanted = nullptr)
      : channel_(std::move(channel)), wanted_(std::move(wanted)) {}

  double wantedHz() const override { return wanted_ ? wanted_() : Demand::EVERY_FRAME; }

protected:
  void interruptPush() noexcept override { channel_->close(); }

  void onClose(const TracedError::Ptr &) noexcept override {
    if (channel_)
      channel_->close(); // downstream `poll()` throws EOS -> orderly stop
  }

  void push(const ConvertedFrame::Ptr &cf) override {
    if (!cf || !channel_)
      return;
    const auto &frame = cf->shared();
    try {
      const Meter::Stopwatch writing;
      channel_->write(frame);
      if (channel_->blocks())
        Meter::DispatchScope::waited(writing.ms());
    } catch (Threading::EOS &) {
      throw Unsubscribe(); // downstream closed the channel — eject self
    }
  }

private:
  const TapChannel::Ptr channel_;
  const std::function<double()> wanted_;
};

using FrameSource = std::shared_ptr<::Stream<ConvertedFrame::Ptr>>;

// A converter thread bound to one camera stream + one target PixelFormat (the
// target IS the selector). TransformStream: its base thread pulls the LATEST
// camera frame (Sub::Latest, latest-wins/drop-stale) and converts into a reused
// buffer, off the capture thread. Instrumented + auto-parking.
class ConverterStream
    : public TransformStream<Frame::Ptr, ConvertedFrame::Ptr> {
public:
  using Ptr = std::shared_ptr<ConverterStream>;
  // `name` = the pipe/node id (meter names ARE node ids, so the topology
  // snapshot folds stats onto nodes by id with no shim).
  static Ptr create(Arv::Stream::Ptr upstream, PixelFormat target,
                    std::string name) {
    return std::make_shared<ConverterStream>(std::move(upstream), target,
                                             std::move(name));
  }
  ConverterStream(Arv::Stream::Ptr upstream, PixelFormat target,
                  std::string name)
      : upstream_(std::move(upstream)), target_(target), name_(name),
        meter_(std::move(name), {"frame"}, {"converted"}, steadyNowMs()) {
    // Topology facts, captured at attach (NAPI thread): the physical input
    // edge (camera node id, graph-contract spelling) + its raw wire format.
    try {
      sourceId_ = std::string("camera/") + upstream_->camera->get_serial();
    } catch (...) {
      sourceId_ = "camera/?";
    }
    try {
      sourceFormat_ = convert<std::string>(
          convert<PixelFormat>(upstream_->camera->get_pixel_format()));
    } catch (...) {
      sourceFormat_ = "unknown";
    }
  }
  ~ConverterStream() override { shutdown(); }

  Meter::Snapshot probe() const { return meter_.probe(steadyNowMs()); }
  PixelFormat target() const { return target_; }
  const std::string &name() const { return name_; }
  // Topology.report(): the ACTUAL input edge (camera/<serial>) + raw format.
  const std::string &sourceId() const { return sourceId_; }
  const std::string &sourceFormat() const { return sourceFormat_; }

protected:
  Stream<Frame::Ptr> *upstream() override { return upstream_.get(); }
  Meter::ThreadMeter *dispatchMeter() override { return &meter_; }

  void stop() override {
    TransformStream::stop();
    // Parked (active→parked edge, stream thread — the single-writer rule over
    // buf_ holds): drop the reused full-frame conversion target instead of
    // retaining it for the lease lifetime. Any in-flight ConvertedFrame still
    // holds its own header ref on the data; the next unpark reallocates via
    // convertFrame().
    buf_.release();
  }

  ConvertedFrame::Ptr transform(const Frame::Ptr &frame) override {
    const int64_t t = steadyNowMs();
    const uint64_t d = upstreamDrops();
    if (d > lastDrops_) { // camera outran the converter (latest-wins overwrote)
      meter_.drop(d - lastDrops_);
      lastDrops_ = d;
    }
    meter_.ingest("frame", t);
    if (!shed_.keep(frame->device_timestamp, demandHz()))
      return nullptr;

    meter_.begin(t);
    const auto c0 = std::chrono::steady_clock::now();
    convertFrame(frame->raw, frame->format, target_, buf_);
    const double convertMs =
        std::chrono::duration<double, std::milli>(
            std::chrono::steady_clock::now() - c0)
            .count();
    meter_.end(steadyNowMs());

    auto cf = ConvertedFrame::create();
    cf->mat = buf_; // header over the reused buffer (see ConvertedFrame doc)
    cf->format = target_;
    cf->deviceTimestamp = frame->device_timestamp;
    cf->systemTimestamp = frame->system_timestamp;
    cf->arrivalNs = frame->arrival_ns;
    cf->exposureUs = frame->exposure_us;
    cf->convertMs = convertMs;
    cf->seq = ++seq_;
    meter_.emit("converted", steadyNowMs());
    return cf;
  }

private:
  Arv::Stream::Ptr upstream_;
  const PixelFormat target_;
  std::string name_;
  std::string sourceId_;     // "camera/<serial>" (topology input edge)
  std::string sourceFormat_; // raw wire format at attach time
  Meter::ThreadMeter meter_; // single writer = this transform thread
  cv::Mat buf_;              // reused conversion target (transform thread only)
  uint64_t lastDrops_ = 0;  // transform-thread only
  uint64_t seq_ = 0;        // transform-thread only
  Demand::Shed shed_;       // transform-thread only
};

// The container dtype tag of a pixel format (graph-contract `Dtype`): >8
// significant bits live in a 16-bit container.
inline const char *dtypeOf(PixelFormat f) {
  return significantBits(f) > 8 ? "U16" : "U8";
}

// The pipe producer: a DIRECT synchronous-consume Subscriber on any
// ConvertedFrame producer (ConverterStream, UndistortStream). `push`
// runs on the producer thread, in the base loop's synchronous dispatch BEFORE
// the next transform — so `offer()` (which copies into the ring) consumes the
// reused buffer safely. MUST NOT be a Sub::Latest/Queue (those retain the Ptr
// past the buffer's validity).
class PipeOfferSubscriber : public Subscriber<ConvertedFrame::Ptr> {
public:
  // `maxBound=false`: fixed-geometry pipes (converter/undistort) — a frame must
  // match the advertised w/h EXACTLY. `maxBound=true` (fovea): w/h are the
  // ring's MAX footprint — any active frame ≤ max is offered, its per-frame
  // w/h riding the slot header (Publisher::offer re-validates ≤ max).
  PipeOfferSubscriber(Pipe::FrameSink *sink, uint32_t width, uint32_t height,
                      bool maxBound = false)
      : sink_(sink), width_(width),
        height_(height), maxBound_(maxBound) {}

  double wantedHz() const override { return sink_ ? sink_->wantedHz() : 0; }

protected:
  void push(const ConvertedFrame::Ptr &cf) override {
    if (!cf || !sink_)
      return;
    const Pixels &m = cf->mat;
    // Geometry guard: exact-match for fixed pipes (a size/format change ⇒ the
    // producer re-advertises); within-max for dynamic fovea pipes (active w/h).
    const auto w = static_cast<uint32_t>(m.cols());
    const auto h = static_cast<uint32_t>(m.rows());
    if (maxBound_ ? (w > width_ || h > height_ || w == 0 || h == 0)
                  : (w != width_ || h != height_))
      return;
    Pipe::FrameInfo info;
    info.width = static_cast<uint32_t>(m.cols());
    info.height = static_cast<uint32_t>(m.rows());
    info.channels = static_cast<uint32_t>(m.channels());
    info.stride = static_cast<uint32_t>(m.step());
    // Bytes per channel element: 1 for U8 (every existing pipe), 4 for a
    // CV_32FC1 disparity map (stereo brick) — the publisher's row/active-byte
    // math multiplies by it so a non-U8 mat is not truncated to 1 byte/elem.
    info.bytesPerElement = static_cast<uint32_t>(m.elemSize1());
    info.bytes = m.bytes();
    // v4: FRAME-BOUND crop origin rides the slot header with the
    // active size (fovea producers set it; full-frame producers leave 0/0).
    info.originX = cf->originX;
    info.originY = cf->originY;
    ShmRing::FrameMeta meta;
    meta.tCapture = static_cast<double>(steadyNowMs());
    meta.convertMs = cf->convertMs;
    meta.deviceTimestamp = cf->deviceTimestamp;
    meta.systemTimestamp = cf->systemTimestamp;
    meta.arrivalNs = cf->arrivalNs;
    sink_->offer(m.data(), info, meta, [&] { return cf->sharedBytes(); });
  }

private:
  Pipe::FrameSink *const sink_;
  const uint32_t width_;
  const uint32_t height_;
  const bool maxBound_;
};

// Meter::Snapshot → JS object, the WorkloadSnapshot schema.
Napi::Value meterSnapshotToJs(Napi::Env env, const Meter::Snapshot &s);

} // namespace Arv
