// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

// The frame-producing node kinds of the stream graph.
// spec: docs/spec/orchestration/stream-graph.md

#include <memory>
#include <mutex>
#include <string>

#include <Graph/Graph.h>
#include <Pipe.h>

#include "ConverterStream.h"

namespace Arv {

class Brick : public Graph::Node {
public:
  using Node::Node;
  // A ConvertedFrame producer a downstream brick may chain on.
  virtual FrameSource frames() const { return nullptr; }

  void checkHandOver(Graph::Node &next) override;
  void handOver(Graph::Node &next) override;

protected:
  static Graph::Status statusOf(StreamStatus s) {
    return {stateName(s.state), s.state == StreamState::Failed ? std::move(s.reason) : ""};
  }
};

// A leased camera: the root its converters and raw bricks read.
class CameraBrick : public Brick {
public:
  explicit CameraBrick(const Graph::Build &a);
  Graph::Status status() override { return statusOf(stream->status()); }

  const Camera::Ptr camera;
  const Arv::Stream::Ptr stream;
};

/** Input `i` as a frame producer or a camera; throws on another kind of node. */
FrameSource framesOf(const Graph::Build &a, size_t i);
const CameraBrick &cameraOf(const Graph::Build &a, size_t i);

// A ConvertedFrame stream offered into its pipe while the pipe has consumers.
// The stream outlives every gate toggle.
template <class S> class StreamBrick : public Brick {
public:
  using Params = void (*)(S &, const Graph::Value &);

  StreamBrick(const Graph::Build &a, std::shared_ptr<S> stream, std::vector<Edge> edges = {},
              Params params = nullptr)
      : Brick(a, std::move(edges)), stream(std::move(stream)), params_(params) {}

  void gate(bool active) override {
    std::scoped_lock lock(mutex_);
    const auto &spec = output->spec();
    if (active && !offer_)
      offer_ = subscribeTo<PipeOfferSubscriber>(stream.get(), output.get(), spec.maxWidth,
                                                spec.maxHeight);
    else if (!active)
      offer_.reset();
  }
  void setParams(const Graph::Value &p) override {
    if (params_)
      params_(*stream, p);
  }
  FrameSource frames() const override { return stream; }
  std::optional<Meter::Snapshot> probe() const override { return stream->probe(); }
  Graph::Status status() override { return statusOf(stream->status()); }
  std::shared_ptr<PortPipe::InPort> inPort(const std::string &name) override {
    if constexpr (requires { stream->inPort(name); })
      return stream->inPort(name);
    return nullptr;
  }

  const std::shared_ptr<S> stream;

private:
  const Params params_;
  std::mutex mutex_;
  Subscription<PipeOfferSubscriber> offer_; // declared last: destroyed first
};

// A stream whose results JS iterates or links to other bricks. It is read by
// name through a handle, and a handle's readers end with the node.
template <class S> class ResultBrick : public Brick {
public:
  using Setter = void (*)(S &, const Graph::Value &);
  using Relink = void (*)(S &, const std::vector<Graph::Node::Ptr> &);

  ResultBrick(const Graph::Build &a, std::shared_ptr<S> stream, Setter params = nullptr, Relink relink = nullptr)
      : Brick(a), stream(std::move(stream)), params_(params), relink_(relink) {}

  void detach() override { stream->finish(); }
  void setParams(const Graph::Value &p) override {
    if (params_)
      params_(*stream, p);
  }
  void relink(const std::vector<Graph::Node::Ptr> &inputs) override {
    if (relink_)
      relink_(*stream, inputs);
  }
  void checkHandOver(Graph::Node &next) override {
    if (stream->subscribed())
      throw std::invalid_argument("graph: " + id + " is being read and cannot be replaced");
    Brick::checkHandOver(next);
  }
  std::optional<Meter::Snapshot> probe() const override { return stream->probe(); }
  Graph::Status status() override { return statusOf(stream->status()); }
  std::shared_ptr<PortPipe::OutPort> outPort(const std::string &name) override {
    if constexpr (requires { S::outPort(stream, name); })
      return S::outPort(stream, name);
    return nullptr;
  }

  const std::shared_ptr<S> stream;

private:
  const Setter params_;
  const Relink relink_;
};

namespace Bricks {

// The result stream of the node `id`; throws when it is no such node.
template <class S> std::shared_ptr<S> results(const std::string &id) {
  const auto brick = std::dynamic_pointer_cast<ResultBrick<S>>(Graph::Engine::instance().find(id));
  if (!brick)
    throw std::invalid_argument("graph: there is no such node " + id);
  return brick->stream;
}

template <class B> std::shared_ptr<B> find(const std::string &id) {
  return std::dynamic_pointer_cast<B>(Graph::Engine::instance().find(id));
}
// The IN port `name` of the node `id`; throws when there is none.
std::shared_ptr<PortPipe::InPort> inPort(const std::string &id, const std::string &name);
// The frames of the node `id`; nullptr when it has none.
FrameSource frameSource(const std::string &id);

} // namespace Bricks

} // namespace Arv
