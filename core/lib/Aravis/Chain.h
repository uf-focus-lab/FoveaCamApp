// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

// Chained bricks: a producer thread whose input is another brick's OwnedFrame
// tap. Demand propagates through the Stream park machinery: start() opens the
// tap (waking the source), stop() closes it (the source parks when nothing else
// demands it). spec: docs/spec/orchestration/core-streams.md#lifetime-order

#include <atomic>
#include <chrono>

#include <opencv2/opencv.hpp>

#include <Threading/Guard.h>

#include "ConverterStream.h"

namespace Arv {

// Latest params written by the JS thread, taken by the brick thread.
template <class P> class LiveParams {
public:
  explicit LiveParams(P initial) : pending_(std::move(initial)) {}
  void set(const P &p) {
    *pending_.ref() = p;
    dirty_.store(true, std::memory_order_release);
  }
  bool take(P &into) {
    if (!dirty_.exchange(false, std::memory_order_acquire))
      return false;
    into = *pending_.ref();
    return true;
  }

private:
  Threading::Guard<P> pending_;
  std::atomic<bool> dirty_{true};
};

// One tap on an upstream brick. interrupt() is sticky: a channel opened after
// it is closed at once, so a thread still inside start() can never block in
// poll() on an upstream that delivers nothing.
class ChainInput {
public:
  using Source = std::shared_ptr<::Stream<ConvertedFrame::Ptr>>;

  ChainInput(Source source, ChannelKind kind)
      : kind_(kind), tap_(Tap{.source = std::move(source)}) {}

  void open(std::function<double()> wanted) {
    lastSeq_ = 0;
    wanted_ = wanted;
    auto ch = kind_.make();
    Source source;
    {
      auto ref = tap_.ref();
      ref->channel = ch;
      source = ref->source;
      if (ref->interrupted || !source)
        ch->close();
    }
    if (!source)
      throw StopIteration();
    try {
      pub_ = subscribeTo<TapPublisher>(source.get(), ch, std::move(wanted));
      if (!pub_->wasAccepted())
        throw std::runtime_error("chain source stream already terminated");
    } catch (...) {
      close();
      throw;
    }
  }

  // Close the channel before unsubscribing: a FIFO source may be blocked in a
  // full push while holding its dispatch; the close wakes it.
  void close() {
    closeChannel();
    pub_.reset();
    auto ref = tap_.ref();
    ref->channel = nullptr;
    if (ref->next)
      ref->source = std::move(ref->next);
  }

  /** Reads `next` from the next poll on; any thread. */
  void relink(Source next) {
    auto ref = tap_.ref();
    if (!ref->channel) {
      ref->source = std::move(next);
      return;
    }
    ref->next = std::move(next);
    ref->channel->close();
  }

  /** Lets go of the source once the brick thread has ended. */
  void release() { *tap_.ref() = Tap{.interrupted = true}; }

  void interrupt() {
    auto ref = tap_.ref();
    ref->interrupted = true;
    if (ref->channel)
      ref->channel->close();
  }

  // The next frame, or nullptr on a spurious wake. Throws StopIteration once
  // the channel is closed (teardown or source death).
  OwnedFrame::Ptr poll(bool wait) {
    auto ch = tap_.ref()->channel;
    if (!ch)
      throw StopIteration();
    OwnedFrame::Ptr in;
    try {
      if (!ch->poll(in, wait))
        return nullptr;
    } catch (Threading::EOS &) {
      const auto [channel, source, next, interrupted] = *tap_.ref();
      if (interrupted)
        throw StopIteration();
      if (next) {
        close();
        open(wanted_);
        return nullptr;
      }
      const auto status = source->status();
      throw std::runtime_error(status.reason.empty() ? "chain source closed" : status.reason);
    }
    if (ch->metered())
      highWater_ = ch->takeHighWater();
    return in;
  }

  // Frames the source published that this input never saw (latest-wins).
  uint64_t seqGap(const OwnedFrame::Ptr &in) {
    const uint64_t gap =
        (lastSeq_ && in->seq > lastSeq_ + 1) ? in->seq - lastSeq_ - 1 : 0;
    lastSeq_ = in->seq;
    return gap;
  }

  bool metered() const { return kind_.type != ChannelKind::Leaky; }
  uint32_t highWater() const { return highWater_; }
  uint32_t capacity() const { return static_cast<uint32_t>(kind_.capacity); }

private:
  void closeChannel() {
    auto ref = tap_.ref();
    if (ref->channel)
      ref->channel->close();
  }

  struct Tap {
    TapChannel::Ptr channel;
    Source source, next; // keep the upstream brick alive
    bool interrupted = false;
  };
  const ChannelKind kind_;
  Threading::Guard<Tap> tap_;
  std::function<double()> wanted_; // brick thread only
  Subscription<TapPublisher> pub_; // exists only while active
  uint64_t lastSeq_ = 0;           // brick thread only
  uint32_t highWater_ = 0;         // brick thread only
};

// Base of every single-input chained stream. Derived destructors MUST call
// interrupt() then shutdown().
template <SmartPtrLike Out> class ChainedStreamOf : public ::Stream<Out> {
public:
  using Source = ChainInput::Source;
  virtual ~ChainedStreamOf() { this->assert_shutdown_called(); }

  void relink(Source source) { input_.relink(std::move(source)); }

protected:
  explicit ChainedStreamOf(Source source, ChannelKind kind = {})
      : input_(std::move(source), kind) {}

  void interrupt() { input_.interrupt(); }
  void start() override {
    input_.open([this] { return inputHz(); });
  }
  void stop() override { input_.close(); }

  Out iterate() override {
    auto in = input_.poll(/*wait=*/true);
    return in ? process(in) : nullptr;
  }

  /** The rate this stream wants from its source; any thread. */
  virtual double inputHz() { return Demand::EVERY_FRAME; }
  virtual Out process(const OwnedFrame::Ptr &input) = 0;

  ChainInput input_;
};

using ChainedStream = ChainedStreamOf<ConvertedFrame::Ptr>;

struct NoParams {};

// What a brick produces from one input frame. Starts as the input's metadata;
// `mat` must stay valid until the next render (the ConvertedFrame contract).
struct BrickOutput {
  Pixels mat;
  PixelFormat format;
  uint32_t originX = 0;
  uint32_t originY = 0;
};

// Shared per-frame frame for single- and two-input bricks: live params,
// metering, metadata forwarding. A render that returns false or throws an
// OpenCV error drops that one frame (metered).
template <class P> class BrickCore {
public:
  BrickCore(std::string name, std::vector<std::string> inputs,
            std::string output, P params)
      : live_(params), params_(std::move(params)), output_(output),
        meter_(std::move(name), std::move(inputs), {std::move(output)},
               steadyNowMs()) {}

  void setParams(const P &p) { live_.set(p); }
  Meter::Snapshot probe() const { return meter_.probe(steadyNowMs()); }

  Meter::ThreadMeter &meter() { return meter_; }
  bool takeParams() { return live_.take(params_); }
  const P &params() const { return params_; }

  template <class Render>
  ConvertedFrame::Ptr run(const OwnedFrame &lead, Render &&render) {
    const int64_t t = steadyNowMs();
    meter_.begin(t);
    const auto c0 = std::chrono::steady_clock::now();
    BrickOutput out{{}, lead.format, lead.originX, lead.originY};
    bool ok = false;
    try {
      ok = render(out);
    } catch (const cv::Exception &) {
      ok = false;
    }
    const double processMs = std::chrono::duration<double, std::milli>(
                                 std::chrono::steady_clock::now() - c0)
                                 .count();
    meter_.end(steadyNowMs());
    if (!ok || out.mat.empty()) {
      meter_.drop();
      return nullptr;
    }
    auto cf = ConvertedFrame::create();
    cf->mat = out.mat;
    cf->format = out.format;
    cf->deviceTimestamp = lead.deviceTimestamp; // stamped once at the source
    cf->systemTimestamp = lead.systemTimestamp;
    cf->arrivalNs = lead.arrivalNs;
    cf->exposureUs = lead.exposureUs;
    cf->convertMs = processMs;
    cf->seq = ++seq_;
    cf->originX = out.originX;
    cf->originY = out.originY;
    meter_.emit(output_, steadyNowMs());
    return cf;
  }

private:
  LiveParams<P> live_;
  P params_; // brick thread only
  const std::string output_;
  Meter::ThreadMeter meter_; // single writer: the brick thread
  uint64_t seq_ = 0;         // brick thread only
};

// A single-input brick: implements render() against the current params.
template <class P> class FrameBrick : public ChainedStream {
public:
  void setParams(const P &p) { core_.setParams(p); }
  Meter::Snapshot probe() const { return core_.probe(); }

protected:
  FrameBrick(Source source, std::string name, std::string output, P params,
             ChannelKind kind = {})
      : ChainedStream(std::move(source), kind),
        core_(std::move(name), {"frame"}, std::move(output),
              std::move(params)) {}

  virtual bool render(const P &params, const OwnedFrame &in,
                      BrickOutput &out) = 0;
  virtual void paramsChanged() {}
  /** A brick whose output depends on more than one input frame overrides this
   *  with EVERY_FRAME. */
  double inputHz() override { return demandHz(); }
  Meter::ThreadMeter *dispatchMeter() override { return &core_.meter(); }

  void stop() override {
    ChainedStream::stop();
    buf_.release();
  }

  ConvertedFrame::Ptr process(const OwnedFrame::Ptr &in) final {
    auto &meter = core_.meter();
    if (const uint64_t gap = input_.seqGap(in))
      meter.drop(gap);
    const int64_t t = steadyNowMs();
    meter.ingest("frame", t);
    if (input_.metered())
      meter.queueDepth(input_.highWater(), input_.capacity(), t);
    if (!shed_.keep(in->deviceTimestamp, inputHz()))
      return nullptr;
    if (core_.takeParams())
      paramsChanged();
    return core_.run(*in, [&](BrickOutput &out) {
      return render(core_.params(), *in, out);
    });
  }

  cv::Mat buf_; // reused output buffer (brick thread only)

private:
  BrickCore<P> core_;
  Demand::Shed shed_; // brick thread only
};

// A two-input brick: each LEFT frame pairs with the newest RIGHT frame.
// Derived destructors MUST call interrupt() then shutdown().
template <class P> class PairedBrick : public ::Stream<ConvertedFrame::Ptr> {
public:
  using Source = ChainInput::Source;
  void setParams(const P &p) { core_.setParams(p); }
  Meter::Snapshot probe() const { return core_.probe(); }
  virtual ~PairedBrick() { assert_shutdown_called(); }

protected:
  PairedBrick(Source left, Source right, std::string name, std::string output,
              P params)
      : left_(std::move(left), ChannelKind::leaky()),
        right_(std::move(right), ChannelKind::leaky()),
        core_(std::move(name), {"left", "right"}, std::move(output),
              std::move(params)) {}

  virtual bool render(const P &params, const OwnedFrame &left,
                      const OwnedFrame &right, BrickOutput &out) = 0;
  virtual void paramsChanged() {}
  virtual void park() {}
  Meter::ThreadMeter *dispatchMeter() override { return &core_.meter(); }

  void interrupt() {
    left_.interrupt();
    right_.interrupt();
  }

  void start() override {
    const auto wanted = [this] { return demandHz(); };
    left_.open(wanted);
    try {
      right_.open(wanted);
    } catch (...) {
      left_.close();
      throw;
    }
  }

  void stop() override {
    left_.close();
    right_.close();
    lastRight_.reset();
    park();
  }

  ConvertedFrame::Ptr iterate() override {
    auto left = left_.poll(/*wait=*/true);
    if (!left)
      return nullptr;
    if (auto r = right_.poll(/*wait=*/false))
      lastRight_ = std::move(r);
    if (!lastRight_)
      return nullptr;
    auto &meter = core_.meter();
    const int64_t t = steadyNowMs();
    if (const uint64_t gap = left_.seqGap(left))
      meter.drop(gap);
    meter.ingest("left", t);
    if (lastRight_->seq != rightSeen_) {
      if (const uint64_t gap = right_.seqGap(lastRight_))
        meter.drop(gap);
      rightSeen_ = lastRight_->seq;
      meter.ingest("right", t);
    }
    if (!shed_.keep(left->deviceTimestamp, demandHz()))
      return nullptr;
    if (core_.takeParams())
      paramsChanged();
    const auto right = lastRight_;
    return core_.run(*left, [&](BrickOutput &out) {
      if (left->mat.size() != right->mat.size() || left->mat.empty())
        return false;
      return render(core_.params(), *left, *right, out);
    });
  }

private:
  ChainInput left_, right_;
  BrickCore<P> core_;
  OwnedFrame::Ptr lastRight_; // brick thread only
  uint64_t rightSeen_ = 0;    // brick thread only
  Demand::Shed shed_;         // brick thread only
};

} // namespace Arv
