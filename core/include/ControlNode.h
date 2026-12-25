// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
#pragma once

// A node that turns the results of its inputs into results, on the threads that
// bring them: the nodes between a tracker and a mirror.
// spec: docs/spec/orchestration/stream-graph.md#control-paths

#include <Aravis/ClockCalibration.h>
#include <Graph/Graph.h>

#include <map>
#include <mutex>

#include "MotionPorts.h"
#include "PortPipe.h"
#include "ThreadMeter.h"

namespace Graph {

inline Value valueOf(double x, double y) { return Value::Object{{"x", x}, {"y", y}}; }
inline std::optional<Motion::Vec2> pointIn(const Value &v) {
  if (!v.present())
    return std::nullopt;
  return Motion::Vec2{v.need("x").asNumber().value(), v.need("y").asNumber().value()};
}

template <class Out> class ControlNode : public Node {
public:
  void detach() override {
    stop();
    out_->end();
  }
  void relink(const std::vector<Ptr> &inputs) override { connect(inputs); }
  std::shared_ptr<PortPipe::OutPort> outPort(const std::string &) override { return port_; }
  std::shared_ptr<void> tap(Tap tap) override {
    std::scoped_lock lock(taps_->mutex);
    const int key = taps_->next++;
    taps_->all.emplace(key, std::move(tap));
    return std::shared_ptr<void>(taps_.get(), [taps = taps_, key](void *) {
      std::scoped_lock lock(taps->mutex);
      taps->all.erase(key);
    });
  }
  std::optional<Meter::Snapshot> probe() const override { return meter_.probe(Arv::steadyNowMs()); }
  Status status() override { return {"running", {}}; }
  void checkHandOver(Node &next) override {
    if (out_->subscribed())
      throw std::invalid_argument("graph: " + id + " is being read and cannot be replaced");
    Node::checkHandOver(next);
  }

  /** Reads `inputs` from here on; the node is complete before. */
  void connect(const std::vector<Ptr> &inputs) {
    std::vector<PortPipe::Link::Ptr> links;
    for (size_t i = 0; i < inputs.size(); ++i) {
      const auto from = inputs[i]->outPort();
      const auto in = from ? reader(i, *from) : nullptr;
      if (!in)
        throw std::invalid_argument("graph: " + id + " cannot read the results of " + inputs[i]->id);
      links.push_back(from->connect(*in, {}));
    }
    links_.swap(links);
    for (const auto &link : links)
      link->release();
  }

protected:
  ControlNode(const Build &a, const char *port, const char *tag)
      : Node(a), port_(PortPipe::makeOutPort<Out>(a.id, port, tag, out_, out_.get())),
        meter_(a.id, portNames(a.kind), {port}, Arv::steadyNowMs()), output_(port) {}

  /** The IN port that takes what `from` offers as input `i`; null for none. */
  virtual std::shared_ptr<PortPipe::InPort> reader(size_t i, const PortPipe::OutPort &from) = 0;

  /** An IN port of input `i` that runs `take` under the node's lock. */
  template <class In>
  std::shared_ptr<PortPipe::InPort> reading(size_t i, const PortPipe::OutPort &from, const char *tag,
                                            std::function<void(const In &)> take) {
    if (from.tag != tag || from.payload != std::type_index(typeid(In)))
      return nullptr;
    const auto &name = inputs[i].port;
    return PortPipe::makeInPort<In>(id, name, tag, [this, name, take = std::move(take)](const In &item) {
      std::scoped_lock lock(mutex_);
      meter_.ingest(name, Arv::steadyNowMs());
      meter_.begin(Arv::steadyNowMs());
      take(item);
      meter_.end(Arv::steadyNowMs());
    });
  }

  void send(Out item) {
    meter_.emit(output_, Arv::steadyNowMs());
    out_->push(std::move(item));
  }
  /** Shows the taps what `describe` makes; it runs only with a tap open. */
  void show(const std::function<Value()> &describe) { taps_->show(describe); }
  /** Ends every delivery; the destructor of each kind calls it first. */
  void stop() {
    for (const auto &link : std::exchange(links_, {}))
      link->release();
  }

  // Outlives the node in the answers still to come.
  struct Taps {
    std::mutex mutex;
    int next = 0;
    std::map<int, Tap> all;

    void show(const std::function<Value()> &describe) {
      std::scoped_lock lock(mutex);
      if (all.empty())
        return;
      const auto value = describe();
      for (const auto &[key, tap] : all)
        tap(value);
    }
  };
  const std::shared_ptr<Taps> taps_ = std::make_shared<Taps>();
  std::mutex mutex_; // the kind's own state

  Meter::ThreadMeter meter_;

private:
  static std::vector<std::string> portNames(const Kind &kind) {
    std::vector<std::string> names;
    for (const auto &port : kind.ports)
      names.push_back(port.name);
    return names;
  }

  const typename Motion::PortSource<Out>::Ptr out_ = Motion::PortSource<Out>::create();
  const std::shared_ptr<PortPipe::OutPort> port_;
  const std::string output_;
  std::vector<PortPipe::Link::Ptr> links_;
};

/** The node of a kind, reading its inputs. */
template <class N> Node::Ptr connected(const Build &a) {
  auto node = std::make_shared<N>(a);
  node->connect(a.inputs);
  return node;
}

} // namespace Graph
