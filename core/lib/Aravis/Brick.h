// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

// One registry for every native producer that publishes into a pipe: attach,
// live params, consumer gate, topology row and shutdown, keyed by the pipe id.
// spec: docs/spec/orchestration/pipes.md#pipe-session

#include <memory>
#include <mutex>
#include <set>
#include <string>
#include <vector>

#include <napi.h>

#include <Pipe.h>

#include "ConverterStream.h"

namespace PortPipe {
struct InPort;
}

namespace Arv {

class Brick {
public:
  using Ptr = std::shared_ptr<Brick>;
  struct Input {
    std::string from;
    std::string port = "frame";
    int lossy = -1;          // -1 = the topology fold's default
    std::string pixelFormat; // empty = the source pipe's advertised format
    std::string dtype;
    std::string schema; // non-empty: an analysis edge, not a frame
  };

  virtual ~Brick() = default;

  const std::string id;
  const std::string kind;
  const std::vector<Input> inputs;

  // Runs on the pipe's consumer transitions.
  virtual void gate(bool active) = 0;
  virtual void detach() { gate(false); }
  // A ConvertedFrame producer a downstream brick may chain on.
  virtual FrameSource frames() const { return nullptr; }
  virtual void setParams(const Napi::Object &) {
    throw std::invalid_argument(kind + " brick has no params");
  }
  virtual Meter::Snapshot probe() const = 0;
  virtual StreamStatus status() { return {}; }
  // A native IN port another node links to, e.g. "exposures".
  virtual std::shared_ptr<PortPipe::InPort> inPort(const std::string &) { return nullptr; }

protected:
  Brick(std::string id, std::string kind, std::vector<Input> inputs)
      : id(std::move(id)), kind(std::move(kind)), inputs(std::move(inputs)) {}
};

// A ConvertedFrame stream offered into its pipe while the pipe has consumers.
// The stream outlives every gate toggle.
template <class S> class StreamBrick : public Brick {
public:
  StreamBrick(std::string id, std::string kind, std::vector<Input> inputs,
              std::shared_ptr<S> stream, const Pipe::PipeSpec &spec)
      : Brick(std::move(id), std::move(kind), std::move(inputs)),
        stream(std::move(stream)),
        sink_(Pipe::PipeHub::instance().sink(this->id)),
        maxBound_(spec.maxWidth != 0),
        width_(spec.maxWidth ? spec.maxWidth : spec.width),
        height_(spec.maxHeight ? spec.maxHeight : spec.height) {}

  void gate(bool active) override {
    std::scoped_lock lock(mutex_);
    if (active && !offer_)
      offer_ = subscribeTo<PipeOfferSubscriber>(stream.get(), sink_, width_,
                                                height_, maxBound_);
    else if (!active)
      offer_.reset();
  }
  FrameSource frames() const override { return stream; }
  Meter::Snapshot probe() const override { return stream->probe(); }
  StreamStatus status() override { return stream->status(); }
  std::shared_ptr<PortPipe::InPort> inPort(const std::string &name) override {
    if constexpr (requires { stream->inPort(name); })
      return stream->inPort(name);
    return nullptr;
  }

  const std::shared_ptr<S> stream;

private:
  Pipe::FrameSink *const sink_;
  const bool maxBound_;
  const uint32_t width_, height_;
  std::mutex mutex_;
  Subscription<PipeOfferSubscriber> offer_; // declared last: destroyed first
};

// Everything a kind's factory gets at attach.
struct BrickAttach {
  std::string id;
  std::vector<std::string> inputs;
  Napi::Object params;
  Napi::Value camera;
  Pipe::PipeSpec spec;

  uint32_t maxWidth() const { return spec.maxWidth ? spec.maxWidth : spec.width; }
  uint32_t maxHeight() const {
    return spec.maxHeight ? spec.maxHeight : spec.height;
  }
  // The live frame producer behind input `i`; throws when there is none.
  FrameSource input(size_t i) const;
};

namespace Bricks {

// Registers `brick` (replacing any brick on the same id) and installs its gate.
void add(napi_env env, Brick::Ptr brick);
bool remove(const std::string &id);
Brick::Ptr find(const std::string &id);
template <class B> std::shared_ptr<B> find(const std::string &id) {
  return std::dynamic_pointer_cast<B>(find(id));
}
// The IN port `name` of the brick on `pipeId`; throws when there is none.
std::shared_ptr<PortPipe::InPort> inPort(const std::string &pipeId, const std::string &name);
// A brick's chainable output or a test source; nullptr when neither exists.
FrameSource frameSource(const std::string &id);

void appendReports(Napi::Env env, Napi::Array &rows,
                   std::set<std::string> &seen);
// Detach every brick, newest first. Idempotent.
void shutdown(napi_env env);

void exportTo(Napi::Env env, Napi::Object &aravis);

} // namespace Bricks

Brick::Ptr makeConvertBrick(const BrickAttach &a);
Brick::Ptr makeRawBrick(const BrickAttach &a);
Brick::Ptr makeRaw12pBrick(const BrickAttach &a);
Brick::Ptr makeUndistortBrick(const BrickAttach &a);
Brick::Ptr makeFoveaBrick(const BrickAttach &a);
Brick::Ptr makeScaleBrick(const BrickAttach &a);
Brick::Ptr makeHeatmapBrick(const BrickAttach &a);
Brick::Ptr makeStereoBrick(const BrickAttach &a);
Brick::Ptr makeCompositeBrick(const BrickAttach &a);
Brick::Ptr makeAlternatingBrick(const BrickAttach &a);
Brick::Ptr makeRasterStackBrick(const BrickAttach &a);
Brick::Ptr makeCompressBrick(const BrickAttach &a);

// Optional finite number field; absent or undefined leaves `out` untouched.
bool readNumber(const Napi::Object &o, const char *key, double &out);

} // namespace Arv
