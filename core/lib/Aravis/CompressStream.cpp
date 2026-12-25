// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Republishes raw or packed raw12p frames zlib-compressed (every frame
// decompresses alone) into a pipe advertised as `<format>/zlib`. The input is
// a bounded queue on the raw brick's in-process tap, never its ring: every
// frame in order, and the oldest is shed, never the camera delayed, when
// compression falls behind. While the
// output has consumers the brick also holds a consumer on the source pipe so
// the capture tap runs. spec: docs/spec/orchestration/pipes.md#compress-pipe

#include <cmath>
#include <thread>
#include <vector>

#include <zlib.h>

#include "RawPipe.h"

namespace Arv {

namespace {

constexpr size_t QUEUED_FRAMES = 8;

class CompressRunner {
public:
  CompressRunner(std::shared_ptr<WindowTapChannel> channel, Pipe::FrameSink *sink,
                 size_t srcSlotBytes, uint32_t srcChannels, int level,
                 Meter::ThreadMeter &meter)
      : channel_(std::move(channel)), sink_(sink), srcChannels_(srcChannels),
        level_(level), meter_(meter) {
    // Worst-case compressed size for a full source slot (compress2 never writes
    // past this). The output pipe's advert must size maxBytes ≥ this; an
    // undersize makes offer() drop the (near-incompressible) frame.
    dst_.resize(static_cast<size_t>(
        ::compressBound(static_cast<uLong>(srcSlotBytes ? srcSlotBytes : 1))));
    thread_ = std::thread([this] { run(); });
  }
  ~CompressRunner() {
    if (channel_)
      channel_->close(); // wake a blocked poll(wait) (EOS -> run() returns)
    if (thread_.joinable())
      thread_.join();
  }
  CompressRunner(const CompressRunner &) = delete;
  CompressRunner &operator=(const CompressRunner &) = delete;

private:
  void run() {
    set_thread_name(meter_.name().c_str());
    while (true) {
      OwnedFrame::Ptr in;
      try {
        if (!channel_->poll(in, /*wait=*/true))
          continue; // spurious wake (Leaky) — no new frame yet
      } catch (Threading::EOS &) {
        return; // channel closed (teardown / source detach)
      }
      if (!in)
        continue;
      if (lastSeq_ && in->seq > lastSeq_ + 1)
        drop(in->seq - lastSeq_ - 1);
      lastSeq_ = in->seq;
      meter_.queueDepth(channel_->takeHighWater(), channel_->capacity(), steadyNowMs());
      compressAndOffer(in);
      channel_->finish(in->seq);
    }
  }

  void drop(uint64_t n) {
    meter_.drop(n);
    unreported_ += static_cast<uint32_t>(n);
  }

  void compressAndOffer(const OwnedFrame::Ptr &in) {
    const int64_t t = steadyNowMs();
    meter_.ingest("frame", t);
    meter_.begin(t);
    uLongf dstLen = static_cast<uLongf>(dst_.size());
    const int rc = ::compress2(dst_.data(), &dstLen, in->mat.data(),
                               static_cast<uLong>(in->mat.bytes()), level_);
    meter_.end(steadyNowMs());
    if (rc != Z_OK) {
      drop(1);
      return;
    }
    Pipe::FrameInfo info;
    // SOURCE identity forwarded verbatim (the compressed consumer must see the
    // source frame's width/height/origin, not the blob shape).
    info.width = in->width();
    info.height = in->height();
    info.channels = srcChannels_;
    info.originX = in->originX;
    info.originY = in->originY;
    info.payloadBytes = static_cast<size_t>(dstLen); // v5 opaque blob length
    info.droppedBefore = std::exchange(unreported_, 0);
    info.seq = in->seq;
    ShmRing::FrameMeta meta;
    meta.tCapture = static_cast<double>(t);
    // Trusted-time: forward the source's device/system time (never restamp).
    meta.deviceTimestamp = in->deviceTimestamp;
    meta.systemTimestamp = in->systemTimestamp;
    meta.arrivalNs = in->arrivalNs;
    {
      Meter::DispatchScope scope(&meter_);
      sink_->offer(dst_.data(), info, meta); // v5 opaque copy of dstLen bytes
    }
    meter_.emit("shm", steadyNowMs());
  }

  const std::shared_ptr<WindowTapChannel> channel_; // the source's in-process tap
  Pipe::FrameSink *const sink_;
  const uint32_t srcChannels_;
  const int level_;
  Meter::ThreadMeter &meter_; // single writer: this runner
  std::vector<uint8_t> dst_;        // compressBound(slot) scratch (runner only)
  uint64_t lastSeq_ = 0;            // runner thread only
  uint32_t unreported_ = 0;         // drops since the last blob, runner thread only
  std::thread thread_;
};

class CompressBrick : public Brick {
public:
  CompressBrick(const Graph::Build &a, std::shared_ptr<RawFrameBrick> source, int level)
      : Brick(a), source_(std::move(source)), level_(level),
        meter_(id, {"frame"}, {"shm"}, steadyNowMs()) {}
  ~CompressBrick() override {
    std::scoped_lock lock(mutex_);
    close();
  }

  void gate(bool active) override {
    std::scoped_lock lock(mutex_);
    if (active && !runner_)
      open();
    else if (!active)
      close();
  }
  std::optional<Meter::Snapshot> probe() const override {
    return meter_.probe(steadyNowMs());
  }
  Graph::Status status() override {
    std::scoped_lock lock(mutex_);
    if (!runner_)
      return {};
    const auto source = source_->status();
    return source.state == "failed" ? source : Graph::Status{"running", {}};
  }

private:
  void open() {
    const auto &source = source_->output->spec();
    channel_ = std::make_shared<WindowTapChannel>(QUEUED_FRAMES);
    output->setBacklog(channel_);
    source_->openTap(channel_);
    try {
      source_->output->connect(Pipe::NO_RING);
      connected_ = true;
      runner_ = std::make_unique<CompressRunner>(channel_, output.get(), source_->slotBytes(),
                                                 source.channels, level_, meter_);
    } catch (...) {
      close();
      throw;
    }
  }

  void close() {
    if (!channel_)
      return;
    source_->closeTap(channel_);
    runner_.reset();
    channel_ = nullptr;
    if (std::exchange(connected_, false))
      source_->output->disconnect(Pipe::NO_RING);
  }

  const std::shared_ptr<RawFrameBrick> source_;
  const int level_;
  Meter::ThreadMeter meter_;
  std::mutex mutex_;
  std::shared_ptr<WindowTapChannel> channel_;
  bool connected_ = false;
  std::unique_ptr<CompressRunner> runner_;
};

const Graph::Kind::Add compress{{
    .name = "compress",
    .ports = {{"frame"}},
    .params = {{"level", "number", true}},
    .make = [](const Graph::Build &a) -> Graph::Node::Ptr {
      auto source = std::dynamic_pointer_cast<RawFrameBrick>(a.inputs[0]);
      if (!source)
        throw std::invalid_argument("compress: " + a.inputs[0]->id + " is not a raw or raw12p node");
      const auto level = a.params.integer("level").value_or(Z_DEFAULT_COMPRESSION);
      if (level < -1 || level > 9)
        throw std::invalid_argument("compress: `level` must be from -1 through 9");
      return std::make_shared<CompressBrick>(a, std::move(source), static_cast<int>(level));
    },
}};

} // namespace

} // namespace Arv
