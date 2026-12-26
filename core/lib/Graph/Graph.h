// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
#pragma once

// The stream graph as data: owners declare nodes, `apply` makes the running
// graph match, `report` reads it back. No N-API.
// spec: docs/spec/orchestration/stream-graph.md

#include <functional>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <vector>

#include <Pipe.h>
#include <ThreadMeter.h>

#include "Value.h"

namespace PortPipe {
struct InPort;
struct OutPort;
}

namespace Graph {

struct Kind;
struct Build;

struct Status {
  std::string state = "parked"; // parked, running, starved or failed
  std::string error;
};

/** One running node. Everything but `gate` is called by the applying thread;
 *  `probe` and `status` read whatever thread the node runs on. */
class Node {
public:
  using Ptr = std::shared_ptr<Node>;
  struct Edge {
    std::string from;
    std::string port = "frame";
    int lossy = -1;          // -1: lossy when the source is a pipe
    std::string pixelFormat; // empty: the source's declared format
    std::string dtype;
    std::string schema; // non-empty: an analysis edge
    bool ring = false;  // read through shared memory
  };

  virtual ~Node() = default;

  const std::string id;
  const std::string kind;
  std::vector<Edge> inputs; // changed by the engine only, on the JS thread
  const Pipe::Publisher::Ptr output; // null for a kind without one

  /** Runs on the 0↔1 transitions of the output's consumers. */
  virtual void gate(bool) {}
  /** After this returns no thread of the node touches its inputs or output. */
  virtual void detach() { gate(false); }
  /** New params in full; only a `live` kind is asked. A throw changes nothing. */
  virtual void setParams(const Value &) {}
  virtual std::optional<Meter::Snapshot> probe() const { return std::nullopt; }
  virtual Status status() { return {}; }
  /** A native IN port another node links to, e.g. "exposures". */
  virtual std::shared_ptr<PortPipe::InPort> inPort(const std::string &) { return nullptr; }
  /** The native OUT port of a node of results; `name` picks one of several. */
  virtual std::shared_ptr<PortPipe::OutPort> outPort(const std::string & = {}) { return nullptr; }
  /** Hands `tap` every result until the handle goes: for display and telemetry,
   *  never on the way to a mirror. Null for a node without results. */
  using Tap = std::function<void(const Value &)>;
  virtual std::shared_ptr<void> tap(Tap) { return nullptr; }

  /** Throws when a reader the graph does not know (a record tap, a link, an
   *  iterator) cannot go on with `next`, the node built in this one's place. */
  virtual void checkHandOver(Node &next);
  /** Moves those readers to `next`; asked only after `checkHandOver`. */
  virtual void handOver(Node &next);
  /** Reads `inputs`, whose formats are the old ones, from the next frame on; an
   *  optional one may have come, gone or been replaced. Asked only of a kind that
   *  `follows` or has an optional port. */
  virtual void relink(const std::vector<Ptr> &) {}

protected:
  /** `edges` default to the build's inputs on the kind's ports. */
  explicit Node(const Build &a, std::vector<Edge> edges = {});
};

/** What a kind builds a node from; every input is running or built. */
struct Build {
  std::string id;
  const Kind &kind;
  const Value &params;
  std::vector<Node::Ptr> inputs;
  Pipe::Publisher::Ptr output;

  const Pipe::PipeSpec &spec() const { return output->spec(); }
  uint32_t maxWidth() const { return spec().maxWidth; }
  uint32_t maxHeight() const { return spec().maxHeight; }
};

/** Formats of the 8-bit pictures bricks work on. */
inline const std::vector<std::string> PICTURES = {"RGBA8", "BGRA8", "RGB8", "BGR8", "Mono8"};

struct Port {
  std::string name;
  /** What it reads: pixel formats, or what a kind without frames `emits`.
   *  Empty: the kind checks for itself. */
  std::vector<std::string> accepts = {};
  /** Only a last port may go unread; a node gains or loses that input while it runs. */
  bool optional = false;
};

struct Param {
  std::string name;
  std::string type; // as TypeScript writes it
  bool optional = false;
};

/** A node kind: `static const Graph::Kind::Add kind{{...}}` in the kind's own
 *  file is all it takes to add one. */
struct Kind {
  std::string name;
  std::vector<Port> ports; // one per input, in order
  /** How many inputs a node has at least. */
  size_t needs() const { return ports.size() - (!ports.empty() && ports.back().optional); }
  std::vector<Param> params;
  bool live = false;   // takes new params while it runs
  bool output = true;  // publishes frames
  bool follows = false; // moves to a replaced input of the same format while it runs
  std::string emits;   // without `output`: "camera", "track", "detect" or a schema
  bool test = false;   // for tests: left out of the generated types
  std::function<Node::Ptr(const Build &)> make;

  struct Add {
    explicit Add(Kind kind);
  };
  static const std::map<std::string, Kind> &all();
};

/** The shared-memory ring other processes and JS workers read a node by. */
struct Expose {
  uint32_t ringDepth = ShmRing::SLOT_COUNT;
  bool operator==(const Expose &) const = default;
};

struct NodeSpec {
  std::string kind;
  std::vector<std::string> inputs;
  Value params;
  std::optional<Pipe::PipeSpec> output; // `id` and `ringDepth` are ignored
  std::optional<Expose> expose;
  bool operator==(const NodeSpec &) const = default;
};

/** Keeps a node producing at up to `maxHz` for a reader outside the graph. */
struct Hold {
  std::string pipe;
  double maxHz = Pipe::NO_RING;
  std::string by; // the service that reads, or empty
  std::string port;
  auto operator<=>(const Hold &) const = default;
};

/** Something that runs outside the graph and is drawn with it. */
struct Service {
  std::string kind;
  std::string transport = "native"; // "js" and "worker" run JavaScript
  std::vector<Node::Edge> inputs;
  std::optional<Node::Edge> output; // the type it emits; `from` is unused
};

struct Description {
  std::map<std::string, NodeSpec> nodes;
  std::vector<Hold> holds;
  std::map<std::string, Service> services;
  std::map<std::string, std::string> labels; // display names of nodes
};

struct Applied {
  uint32_t epoch = 0;
  std::string shmName; // empty without `expose`
};

struct Row {
  std::string id, kind, transport;
  std::vector<std::string> owners;
  std::vector<Node::Edge> inputs;
  std::vector<Hold> holds; // readers of this node
  Pipe::Publisher::Ptr output;
  std::string label;
  std::optional<Node::Edge> emits;
  std::optional<Meter::Snapshot> stats;
  Status status;
};

class Engine {
public:
  static Engine &instance();

  /** Makes `owner`'s part of the graph equal `description`, or throws and
   *  changes nothing. An empty description is teardown and never throws.
   *  Returns the owner's nodes. */
  std::map<std::string, Applied> apply(const std::string &owner, Description description);
  /** New params for a `live` node `owner` alone declares, without planning;
   *  false when only `apply` can make the change. */
  bool patch(const std::string &owner, const std::string &id, const Value &params);
  /** What an apply on this running graph would do: every node afterwards, producers
   *  first, and those built anew. Throws as `apply` does; builds nothing. */
  struct Outcome {
    std::vector<std::string> order, replaced;
  };
  static Outcome check(const std::string &owner, const Description &next, std::map<std::string, Description> owners,
                       std::map<std::string, NodeSpec> live);
  std::vector<Row> report() const;
  std::vector<std::string> owners() const;
  bool owns(const std::string &owner) const; // whether `owner` declares anything
  Node::Ptr find(const std::string &id) const;

private:
  struct Live {
    NodeSpec spec;
    Node::Ptr node;
  };
  struct Plan;

  Plan plan(const std::string &owner, const Description &next) const;
  void build(Plan &plan);
  void commit(const std::string &owner, Description next, Plan &plan);

  mutable std::mutex applying_; // one apply or report at a time
  mutable std::mutex mutex_;    // `live_`, for `find` on any thread
  std::map<std::string, Live> live_;
  std::vector<std::string> order_; // producers first
  std::map<std::string, Description> owners_;
};

} // namespace Graph
