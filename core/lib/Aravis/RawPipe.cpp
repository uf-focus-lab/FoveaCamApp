// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Aravis.attachRawPipe(camera, pipeId)     unpacked sensor container
// Aravis.attachRaw12pPipe(camera, pipeId)  packed wire bytes
// Both detach through Aravis.detachBrick(pipeId).

#include <algorithm>

#include <napi-helper.h>

#include "RawPipe.h"

using namespace Napi;

namespace Arv {

// Publish one owned copy into the latest-wins taps. The camera thread only
// copies for in-process consumers and never waits for the compressor.
class RawFrameFanout {
public:
  void add(const TapChannel::Ptr &ch) {
    std::scoped_lock lock(mutex_);
    channels_.push_back(ch);
    count_.store(channels_.size(), std::memory_order_release);
  }

  void remove(const TapChannel::Ptr &ch) {
    std::scoped_lock lock(mutex_);
    std::erase(channels_, ch);
    count_.store(channels_.size(), std::memory_order_release);
  }

  void close() {
    std::scoped_lock lock(mutex_);
    for (const auto &ch : channels_)
      ch->close();
    channels_.clear();
    count_.store(0, std::memory_order_release);
  }

  bool active() const { return count_.load(std::memory_order_acquire) != 0; }

  void publish(const cv::Mat &mat, const ShmRing::FrameMeta &meta) {
    auto frame = OwnedFrame::create();
    const Meter::Stopwatch copying;
    frame->mat = mat.clone();
    Meter::DispatchScope::copied(Meter::CopyTo::Tap, mat.total() * mat.elemSize(),
                                 copying.ms());
    frame->deviceTimestamp = meta.deviceTimestamp;
    frame->systemTimestamp = meta.systemTimestamp;
    frame->seq = ++sequence_;

    std::scoped_lock lock(mutex_);
    std::erase_if(channels_, [&](const auto &ch) {
      try {
        ch->write(frame);
        return false;
      } catch (const Threading::EOS &) {
        return true;
      }
    });
    count_.store(channels_.size(), std::memory_order_release);
  }

private:
  std::mutex mutex_;
  std::vector<TapChannel::Ptr> channels_;
  std::atomic<size_t> count_{0};
  uint64_t sequence_ = 0; // camera thread only
};

RawFrameBrick::RawFrameBrick(std::string id, std::string kind, Brick::Input input,
                             const Pipe::PipeSpec &spec)
    : Brick(std::move(id), std::move(kind), {std::move(input)}),
      maxBytes_(spec.maxBytes ? spec.maxBytes : spec.bytesPerFrame),
      fanout_(std::make_unique<RawFrameFanout>()) {}

RawFrameBrick::~RawFrameBrick() { fanout_->close(); }

void RawFrameBrick::detach() {
  gate(false);
  fanout_->close();
}

void RawFrameBrick::openTap(const TapChannel::Ptr &channel) {
  fanout_->add(channel);
}

void RawFrameBrick::closeTap(const TapChannel::Ptr &channel) {
  fanout_->remove(channel);
  channel->close();
}

namespace {

class RawPipeSubscriber : public Subscriber<Frame::Ptr> {
public:
  RawPipeSubscriber(Pipe::FrameSink *sink, uint32_t maxW, uint32_t maxH,
                    uint32_t channels, size_t maxBytes,
                    Meter::ThreadMeter *meter, RawFrameFanout &fanout)
      : sink_(sink), maxW_(maxW), maxH_(maxH), channels_(channels),
        maxBytes_(maxBytes), meter_(meter), fanout_(fanout) {}

protected:
  void push(const Frame::Ptr &frame) override {
    if (!frame || !sink_)
      return;
    const cv::Mat &m = frame->raw; // sensor container (full bit depth)
    const auto w = static_cast<uint32_t>(m.cols);
    const auto h = static_cast<uint32_t>(m.rows);
    const int64_t t = steadyNowMs();
    // Fixed-geometry guard: a camera pipe's active size must fit the advertised
    // max footprint (a resolution change ⇒ the session re-advertises).
    if (w == 0 || h == 0 || w > maxW_ || h > maxH_ ||
        static_cast<uint32_t>(m.channels()) != channels_ ||
        m.total() * m.elemSize() > maxBytes_) {
      if (meter_)
        meter_->drop();
      return;
    }
    if (meter_)
      meter_->ingest("frame", t);
    if (meter_)
      meter_->begin(t);
    Pipe::FrameInfo info;
    info.width = w;
    info.height = h;
    info.channels = static_cast<uint32_t>(m.channels());
    info.stride = static_cast<uint32_t>(m.step);
    // Bytes per channel element (1 for Mono8/Bayer8, 2 for Mono16/12p→16-bit) —
    // the publisher's tight-packed row math multiplies by it so a >8-bit
    // container publishes uncorrupted.
    info.bytesPerElement = static_cast<uint32_t>(m.elemSize1());
    info.bytes = static_cast<size_t>(m.cols) * m.rows * m.channels() *
                 m.elemSize1();
    ShmRing::FrameMeta meta;
    meta.tCapture = static_cast<double>(t);
    // Owner-applied calibrated device time + host system time (trusted-time:
    // timestamps between nodes are always trusted — never restamped here).
    meta.deviceTimestamp = frame->device_timestamp;
    meta.systemTimestamp = frame->system_timestamp;
    {
      Meter::DispatchScope scope(meter_);
      sink_->offer(m.data, info, meta); // synchronous copy into the ring
      if (fanout_.active())
        fanout_.publish(m, meta);
    }
    if (meter_) {
      const int64_t done = steadyNowMs(); // one clock read, not two
      meter_->end(done);
      meter_->emit("shm", done);
    }
  }

private:
  Pipe::FrameSink *const sink_;
  const uint32_t maxW_, maxH_, channels_;
  const size_t maxBytes_;
  Meter::ThreadMeter *const meter_; // owned by the brick; single writer here
  RawFrameFanout &fanout_;
};

class RawBrick : public RawFrameBrick {
public:
  RawBrick(std::string id, Brick::Input input, Arv::Stream::Ptr source,
           const Pipe::PipeSpec &spec)
      : RawFrameBrick(id, "raw", std::move(input), spec), source_(std::move(source)),
        sink_(Pipe::PipeHub::instance().sink(this->id)),
        maxW_(spec.maxWidth ? spec.maxWidth : spec.width),
        maxH_(spec.maxHeight ? spec.maxHeight : spec.height),
        channels_(spec.channels),
        meter_(this->id, {"frame"}, {"shm"}, steadyNowMs()) {}

  void gate(bool active) override {
    std::scoped_lock lock(mutex_);
    if (active && !subscriber_)
      subscriber_ = subscribeTo<RawPipeSubscriber>(source_.get(), sink_, maxW_,
                                                   maxH_, channels_, slotBytes(),
                                                   &meter_, fanout());
    else if (!active)
      subscriber_.reset();
  }
  Meter::Snapshot probe() const override {
    return meter_.probe(steadyNowMs());
  }
  StreamStatus status() override {
    std::scoped_lock lock(mutex_);
    return subscriber_ ? source_->status() : StreamStatus{};
  }

private:
  const Arv::Stream::Ptr source_;
  Pipe::FrameSink *const sink_;
  const uint32_t maxW_, maxH_, channels_;
  Meter::ThreadMeter meter_; // single writer: the capture thread
  std::mutex mutex_;
  Subscription<RawPipeSubscriber> subscriber_;
};

std::string cameraNodeId(const Arv::Camera::Ptr &camera) {
  try {
    return std::string("camera/") + camera->get_serial();
  } catch (...) {
    return "camera/?";
  }
}

} // namespace

class StreamKeepAlive : public Subscriber<Frame::Ptr> {
protected:
  void push(const Frame::Ptr &) override {}
};

// The packed producer: an `Arv::Stream::BufferTap` (not a Frame::Ptr Subscriber
// — the packed bytes are gone by the time any Frame exists). Registers itself on
// the stream's buffer-tap registry at construction and unregisters at
// destruction; `onBuffer` runs on the CAPTURE thread synchronously inside
// iterate(), copying the payload into the ring BEFORE the ArvBuffer is requeued
// (extract-before-release at buffer level). It ALSO holds a `StreamKeepAlive` so
// the capture loop actually runs on-demand.
class Raw12pTap : public Arv::Stream::BufferTap {
public:
  Raw12pTap(Arv::Stream *stream, Pipe::FrameSink *sink, uint32_t maxRowBytes,
            uint32_t maxRows, size_t maxBytes, Meter::ThreadMeter *meter,
            RawFrameFanout &fanout)
      : stream_(stream), sink_(sink), maxRowBytes_(maxRowBytes),
        maxRows_(maxRows), maxBytes_(maxBytes), meter_(meter), fanout_(fanout) {
    if (stream_) {
      stream_->addBufferTap(this);          // iterate() → onBuffer
      try {
        keepAlive_ = subscribeTo<StreamKeepAlive>(stream_); // run the loop
      } catch (...) {
        stream_->removeBufferTap(this);
        throw;
      }
    }
  }
  ~Raw12pTap() {
    if (stream_)
      stream_->removeBufferTap(this); // stop onBuffer (blocks on in-flight copy)
    keepAlive_.reset();               // then park the capture loop (unsubscribe)
  }

  void onBuffer(ArvBuffer *buffer, int64_t clockOffsetNs) override {
    if (!buffer || !sink_)
      return;
    if (arv_buffer_get_status(buffer) != ARV_BUFFER_STATUS_SUCCESS) {
      if (meter_)
        meter_->drop();
      return;
    }
    size_t payloadSize = 0;
    const void *data = arv_buffer_get_data(buffer, &payloadSize);
    if (!data || payloadSize == 0) {
      if (meter_)
        meter_->drop();
      return;
    }
    const int64_t t = steadyNowMs();
    // Represent the verbatim payload as tight rows for the ring's row-by-row
    // copy. Preserve the image row count when the payload divides evenly (the
    // common case — every whole-byte format, and packed 12p on even widths);
    // otherwise fall back to ONE contiguous blob (`rows==1`). Either way the
    // copy is `rowBytes*rows == payloadSize` bytes, verbatim — the tap makes no
    // assumption about the wire packing layout.
    const uint32_t imgH = arv_buffer_get_image_height(buffer);
    const uint32_t rows = (imgH > 0 && (payloadSize % imgH) == 0) ? imgH : 1u;
    const uint32_t rowBytes = static_cast<uint32_t>(payloadSize / rows);
    // Fixed-footprint guard: the packed payload must fit the advertised max
    // (advertise in the PACKED representation — maxWidth ≥ rowBytes, maxHeight ≥
    // rows, maxBytes ≥ payloadSize); a wire-format/resolution change ⇒
    // re-advertise. offer() re-checks identically and would drop anyway.
    if (rowBytes == 0 || rowBytes > maxRowBytes_ || rows > maxRows_ ||
        payloadSize > maxBytes_) {
      if (meter_)
        meter_->drop();
      return;
    }
    if (meter_) {
      meter_->ingest("frame", t);
      meter_->begin(t);
    }
    Pipe::FrameInfo info;
    info.width = rowBytes;
    info.height = rows;
    info.channels = 1;
    info.bytesPerElement = 1;   // a raw byte stream (the packing is opaque)
    info.stride = rowBytes;     // tight — the payload is already contiguous
    info.bytes = payloadSize;
    ShmRing::FrameMeta meta;
    meta.tCapture = static_cast<double>(t);
    // Owner-applied calibrated device time — computed EXACTLY as Frame's ctor
    // (raw device counter + the SAME clock offset iterate() passed to
    // Frame::create), so raw12p and raw stamp identical times for one frame
    // (trusted-time: applied once at the source, never restamped downstream).
    meta.deviceTimestamp = static_cast<uint64_t>(
        static_cast<int64_t>(arv_buffer_get_timestamp(buffer)) + clockOffsetNs);
    meta.systemTimestamp = arv_buffer_get_system_timestamp(buffer);
    {
      Meter::DispatchScope scope(meter_);
      sink_->offer(data, info, meta); // synchronous copy into the ring, pre-requeue
      if (fanout_.active()) {
        cv::Mat packed(static_cast<int>(rows), static_cast<int>(rowBytes),
                       CV_8UC1, const_cast<void *>(data));
        fanout_.publish(packed, meta);
      }
    }
    if (meter_) {
      const int64_t done = steadyNowMs(); // one clock read, not two
      meter_->end(done);
      meter_->emit("shm", done);
    }
  }

private:
  Arv::Stream *const stream_; // the tap registry we (un)register on
  Pipe::FrameSink *const sink_;
  const uint32_t maxRowBytes_, maxRows_;
  const size_t maxBytes_;
  Meter::ThreadMeter *const meter_; // owned by the binding; single writer here
  RawFrameFanout &fanout_;
  Subscription<StreamKeepAlive> keepAlive_; // holds the capture loop open
};

namespace {

class Raw12pBrick : public RawFrameBrick {
public:
  Raw12pBrick(std::string id, std::string sourceId, Arv::Stream::Ptr source,
              const Pipe::PipeSpec &spec)
      : RawFrameBrick(id, "raw12p",
                      {std::move(sourceId), "frame", -1, spec.pixelFormat, spec.dtype},
                      spec),
        source_(std::move(source)),
        sink_(Pipe::PipeHub::instance().sink(this->id)),
        maxRowBytes_(spec.maxWidth ? spec.maxWidth : spec.width),
        maxRows_(spec.maxHeight ? spec.maxHeight : spec.height),
        meter_(this->id, {"frame"}, {"shm"}, steadyNowMs()) {}

  void gate(bool active) override {
    std::scoped_lock lock(mutex_);
    if (active && !tap_)
      tap_ = std::make_unique<Raw12pTap>(source_.get(), sink_, maxRowBytes_,
                                        maxRows_, slotBytes(), &meter_, fanout());
    else if (!active)
      tap_.reset();
  }

  Meter::Snapshot probe() const override { return meter_.probe(steadyNowMs()); }

  StreamStatus status() override {
    std::scoped_lock lock(mutex_);
    return tap_ ? source_->status() : StreamStatus{};
  }

private:
  const Arv::Stream::Ptr source_;
  Pipe::FrameSink *const sink_;
  const uint32_t maxRowBytes_, maxRows_;
  Meter::ThreadMeter meter_;
  std::mutex mutex_;
  std::unique_ptr<Raw12pTap> tap_;
};

} // namespace

Brick::Ptr makeRawBrick(const BrickAttach &a) {
  auto camera = convert<Arv::Camera::Ptr>(a.camera);
  Brick::Input input{cameraNodeId(camera), "frame", -1, a.spec.pixelFormat,
                     a.spec.dtype};
  return std::make_shared<RawBrick>(a.id, std::move(input),
                                    Arv::Stream::get(camera), a.spec);
}

Brick::Ptr makeRaw12pBrick(const BrickAttach &a) {
  auto camera = convert<Arv::Camera::Ptr>(a.camera);
  return std::make_shared<Raw12pBrick>(a.id, cameraNodeId(camera),
                                      Arv::Stream::get(camera), a.spec);
}

} // namespace Arv
