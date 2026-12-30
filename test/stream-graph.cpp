// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The rules of `Graph::Engine::apply` on nodes with real threads, without
// Node.js. spec: docs/spec/orchestration/stream-graph.md

#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <thread>

#include <Graph/Graph.h>
#include <Stream/Stream.h>

using namespace Graph;
using namespace std::chrono_literals;

namespace {

#define CHECK(condition)                                                                           \
  do {                                                                                             \
    if (!(condition)) {                                                                            \
      std::fprintf(stderr, "stream-graph.cpp:%d: %s\n", __LINE__, #condition);                     \
      std::exit(1);                                                                                \
    }                                                                                              \
  } while (0)

std::vector<std::string> events;
std::atomic<int> alive{0};

using Payload = std::shared_ptr<uint8_t>;

struct Counter : ::Stream<Payload> {
  explicit Counter(int value) : value(value) {}
  ~Counter() { shutdown(); }
  void start() override {}
  void stop() override {}
  Payload iterate() override {
    std::this_thread::sleep_for(200us);
    return std::make_shared<uint8_t>(static_cast<uint8_t>(value.load()));
  }
  std::atomic<int> value;
};

struct Offer : Subscriber<Payload> {
  Offer(Pipe::FrameSink &sink, std::atomic<int> &last) : sink(sink), last(last) {}
  void push(const Payload &frame) override {
    Pipe::FrameInfo info{1, 1, 1, 1, 1};
    sink.offer(frame.get(), info, {});
    last = *frame;
  }
  Pipe::FrameSink &sink;
  std::atomic<int> &last;
};

// A reader no owner declares, as a link into the node is.
struct Reader {
  std::string follows;
  std::string node;
};
std::map<std::string, Reader> readers;

struct TestNode : Node {
  TestNode(const Build &a, std::shared_ptr<Counter> stream) : Node(a), stream(std::move(stream)) {
    alive++;
  }
  ~TestNode() override {
    offer.reset();
    alive--;
  }
  void gate(bool active) override {
    if (active && refuse)
      throw std::runtime_error("refused to start");
    if (active && !offer)
      offer = subscribeTo<Offer>(stream.get(), *output, last);
    else if (!active)
      offer.reset();
  }
  void detach() override {
    gate(false);
    events.push_back("-" + id);
  }
  void setParams(const Value &params) override {
    const int value = static_cast<int>(*params.number("value"));
    if (value < 0)
      throw std::invalid_argument("`value` must not be negative");
    stream->value = value;
  }
  void checkHandOver(Node &next) override {
    Node::checkHandOver(next);
    if (const auto it = readers.find(id); it != readers.end() && it->second.follows != next.kind)
      throw std::invalid_argument("graph: " + id + " has a reader that cannot follow");
  }
  void handOver(Node &next) override {
    Node::handOver(next);
    if (const auto it = readers.find(id); it != readers.end())
      it->second.node = next.kind;
    events.push_back(">" + id);
  }
  void relink(const std::vector<Ptr> &inputs) override {
    stream = std::dynamic_pointer_cast<TestNode>(inputs[0])->stream;
    offer.reset();
    gate(true);
    events.push_back("~" + id);
  }
  Status status() override { return {offer ? "running" : "parked", {}}; }

  std::shared_ptr<Counter> stream;
  std::atomic<int> last{-1};
  bool refuse = false;
  Subscription<Offer> offer;
};

const Kind::Add source{{.name = "test-source", .params = {{"value", "number"}}, .live = true,
                        .make = [](const Build &a) {
                          events.push_back("+" + a.id);
                          return std::make_shared<TestNode>(
                              a, std::make_shared<Counter>(static_cast<int>(*a.params.number("value"))));
                        }}};
const Kind::Add relay{{.name = "test-relay", .ports = {{"frame", {"Mono8", "test"}}},
                       .params = {{"fail", "string", true}, {"tag", "number", true}},
                       .make = [](const Build &a) {
                         if (a.params.text("fail") == "build")
                           throw std::runtime_error("refused to build");
                         events.push_back("+" + a.id);
                         auto node = std::make_shared<TestNode>(
                             a, std::dynamic_pointer_cast<TestNode>(a.inputs[0])->stream);
                         node->refuse = a.params.text("fail") == "start";
                         return node;
                       }}};
Node::Ptr relayed(const Build &a) {
  events.push_back("+" + a.id);
  return std::make_shared<TestNode>(a, std::dynamic_pointer_cast<TestNode>(a.inputs[0])->stream);
}
const Kind::Add follower{{.name = "test-follower", .ports = {{"frame", {"Mono8"}}}, .params = {{"tag", "number", true}},
                          .follows = true, .make = relayed}};
const Kind::Add twin{{.name = "test-twin", .ports = {{"frame"}}, .make = relayed}};
const Kind::Add device{{.name = "test-device", .output = false, .emits = "device",
                        .make = [](const Build &a) {
                          return std::make_shared<TestNode>(a, nullptr);
                        }}};

Pipe::PipeSpec byte() {
  Pipe::PipeSpec spec;
  spec.pixelFormat = "Mono8";
  spec.dtype = "U8";
  spec.width = spec.height = spec.stride = 1;
  spec.bytesPerFrame = 1;
  return spec;
}
NodeSpec src(int value, bool exposed = false) {
  return {"test-source", {}, Value::Object{{"value", value}}, byte(),
          exposed ? std::optional(Expose{4}) : std::nullopt};
}
NodeSpec rel(std::string from, Value::Object params = {}) {
  return {"test-relay", {std::move(from)}, std::move(params), byte(), std::nullopt};
}

template <class F> std::string thrown(F &&step) {
  try {
    step();
  } catch (const std::exception &e) {
    return e.what();
  }
  return "";
}
bool has(const std::string &text, const char *part) { return text.find(part) != std::string::npos; }

template <class F> bool eventually(F &&condition) {
  for (int i = 0; i < 2000; ++i, std::this_thread::sleep_for(1ms))
    if (condition())
      return true;
  return false;
}
std::shared_ptr<TestNode> node(Engine &g, const char *id) {
  return std::dynamic_pointer_cast<TestNode>(g.find(id));
}
using Events = std::vector<std::string>;
Events take() { return std::exchange(events, {}); }

// What `report` says without the meters: equal means nothing changed.
std::vector<std::string> shape(const Engine &g) {
  std::vector<std::string> out;
  for (const auto &row : g.report()) {
    std::string line = row.id + ":" + row.kind + ":" + row.status.state;
    if (row.output)
      line += "#" + std::to_string(row.output->epoch()) + "*" + std::to_string(row.output->consumers());
    for (const auto &owner : row.owners)
      line += "@" + owner;
    for (const auto &input : row.inputs)
      line += "<" + input.from;
    out.push_back(line);
  }
  return out;
}

void reconcile() {
  Engine g;
  g.apply("a", {.nodes = {{"s", src(1)}, {"r", rel("s")}, {"q", rel("r")}}, .holds = {{"q"}}});
  CHECK(take() == (Events{"+s", "+r", "+q"}));
  CHECK(eventually([&] { return node(g, "q")->last == 1; }));
  CHECK(node(g, "s")->status().state == "parked"); // nothing reads its pipe
  const auto kept = g.find("r");
  const auto epoch = g.find("q")->output->epoch();

  // The same description changes nothing; a live param patches in place.
  g.apply("a", {.nodes = {{"s", src(1)}, {"r", rel("s")}, {"q", rel("r")}}, .holds = {{"q"}}});
  g.apply("a", {.nodes = {{"s", src(2)}, {"r", rel("s")}, {"q", rel("r")}}, .holds = {{"q"}}});
  CHECK(take().empty() && g.find("r") == kept && g.find("q")->output->epoch() == epoch);
  CHECK(eventually([&] { return node(g, "q")->last == 2; }));

  // A param the kind takes only at build replaces it and what depends on it.
  g.apply("a", {.nodes = {{"s", src(2)}, {"r", rel("s", {{"tag", 1}})}, {"q", rel("r")}}, .holds = {{"q"}}});
  CHECK(take() == (Events{"+r", "+q", ">q", "-q", ">r", "-r"}));
  CHECK(g.find("q")->output->epoch() == epoch + 1);
  CHECK(eventually([&] { return node(g, "q")->last == 2; })); // the hold moved along

  // Dropping the hold parks; teardown runs consumers first.
  g.apply("a", {.nodes = {{"s", src(2)}, {"r", rel("s", {{"tag", 1}})}, {"q", rel("r")}}});
  CHECK(node(g, "q")->status().state == "parked");
  g.apply("a", {});
  CHECK(take() == (Events{"-q", "-r", "-s"}));
  CHECK(g.report().empty() && g.owners().empty() && alive == 1); // `kept`
}

void allOrNothing() {
  Engine g;
  const Description good{.nodes = {{"s", src(1)}, {"r", rel("s")}}, .holds = {{"r"}}};
  g.apply("a", good);
  take();
  const auto before = shape(g);
  const auto refused = [&](Description next, const char *why) {
    const auto message = thrown([&] { g.apply("a", std::move(next)); });
    if (!has(message, why))
      std::fprintf(stderr, "expected \"%s\", got \"%s\"\n", why, message.c_str());
    CHECK(has(message, why));
    CHECK(shape(g) == before);
    CHECK(alive == 2);
  };
  refused({.nodes = {{"s", {"no-such", {}, {}, byte()}}}}, "unknown kind no-such");
  refused({.nodes = {{"r", rel("ghost")}}}, "ghost is read but is no node");
  refused({.nodes = {{"x", rel("y")}, {"y", rel("x")}}}, "part of a cycle");
  refused({.nodes = {{"x", rel("x")}}}, "part of a cycle");
  refused({.nodes = {{"s", {"test-source", {}, {}, byte()}}}}, "needs the param `value`");
  refused({.nodes = {{"s", src(1)}, {"r", rel("s", {{"typo", 1}})}}}, "has no param `typo`");
  refused({.nodes = {{"s", {"test-source", {"r"}, Value::Object{{"value", 1}}, byte()}}, {"r", rel("s")}}},
          "takes 0 inputs, not 1");
  refused({.nodes = {{"s", {"test-source", {}, Value::Object{{"value", 1}}}}}}, "needs an output");
  refused({.holds = {{"ghost"}}}, "ghost is read but is no node");
  refused({.nodes = {{"s", src(1)}}, .holds = {{"s", 60}}}, "ring rate without `expose`");
  // The source would change in place and the new relays build before `z` fails.
  refused({.nodes = {{"s", src(5)}, {"r", rel("s", {{"tag", 2}})}, {"z", rel("r", {{"fail", "build"}})}}},
          "refused to build");
  refused({.nodes = {{"s", src(5)}, {"r", rel("s")}, {"z", rel("r", {{"fail", "start"}})}},
           .holds = {{"r"}, {"z"}}},
          "refused to start");
  refused({.nodes = {{"s", src(-1)}, {"r", rel("s")}}, .holds = {{"r"}}}, "must not be negative");
  CHECK(node(g, "s")->stream->value == 1);
  CHECK(eventually([&] { return node(g, "r")->last == 1; }));
  g.apply("a", {});
  CHECK(alive == 0);
}

void ownership() {
  Engine g;
  g.apply("a", {.nodes = {{"s", src(1)}}});
  g.apply("b", {.nodes = {{"s", src(1)}, {"r", rel("s")}}, .holds = {{"r"}}});
  CHECK(has(thrown([&] { g.apply("b", {.nodes = {{"s", src(2)}}}); }), "declared differently by a and b"));
  // An owner that dies takes only what no one else names or reads.
  g.apply("a", {});
  CHECK(g.find("s") && node(g, "r")->status().state == "running");
  g.apply("c", {.nodes = {{"q", rel("r")}}, .holds = {{"r"}}});
  g.apply("b", {});
  CHECK(g.find("s") && g.find("r") && g.find("q"));
  CHECK(node(g, "r")->output->consumers() == 1);
  g.apply("c", {});
  CHECK(g.report().empty() && alive == 0);
}

// Readers outside the description move along with a replaced node, or keep it.
void handOver() {
  Engine g;
  const auto graph = [](int tag, Pipe::PipeSpec out = byte()) {
    auto r = rel("s", {{"tag", tag}});
    r.output = out;
    return Description{.nodes = {{"s", src(1)}, {"r", r}, {"f", {"test-follower", {"r"}, {}, byte()}}},
                       .holds = {{"f"}, {"r"}}};
  };
  g.apply("a", graph(0));
  std::atomic<int> recorded{0};
  int moved = 0;
  auto old = g.find("r")->output;
  old->addRecordTap(1, [&](auto &&...) { recorded++; }, [&](Pipe::Publisher &next) { moved += &next != old.get(); });
  readers["r"] = {"test-relay", ""};
  const auto follower = g.find("f");
  take();

  g.apply("a", graph(1));
  CHECK(take() == (Events{"+r", "~f", ">r", "-r"}));
  CHECK(g.find("f") == follower && moved == 1 && readers["r"].node == "test-relay");
  CHECK(!old->recorded() && g.find("r")->output->recorded());
  const int before = recorded;
  CHECK(eventually([&] { return recorded > before + 5; }));

  const auto state = shape(g);
  const auto refused = [&](Description next, const char *why) {
    CHECK(has(thrown([&] { g.apply("a", std::move(next)); }), why));
    CHECK(shape(g) == state && moved == 1);
    const int count = recorded;
    CHECK(eventually([&] { return recorded > count; }));
  };
  auto wide = byte();
  wide.maxBytes = 2;
  refused(graph(1, wide), "r is being recorded and cannot change its format");
  auto other = graph(1);
  other.nodes.at("r") = {"test-twin", {"s"}, {}, byte()};
  refused(other, "r has a reader that cannot follow");

  g.find("r")->output->removeRecordTap(1);
  readers.clear();
  // A follower of another format is built anew.
  g.apply("a", graph(1, wide));
  CHECK(g.find("f") != follower);
  g.apply("a", {});
  take();
}

void formats() {
  Engine g;
  auto other = src(1);
  other.output->pixelFormat = "RGBA8";
  CHECK(has(thrown([&] { g.apply("a", {.nodes = {{"s", other}, {"r", rel("s")}}}); }),
            "r (test-relay) reads Mono8, test as `frame`, not the RGBA8 of s"));
  CHECK(has(thrown([&] { g.apply("a", {.nodes = {{"d", {"test-device", {}, {}}}, {"r", rel("d")}}}); }),
            "not the device of d"));
  CHECK(take().empty() && g.report().empty());
}

void patches() {
  Engine g;
  g.apply("a", {.nodes = {{"s", src(1)}, {"r", rel("s")}}, .holds = {{"r"}}});
  const Value next = Value::Object{{"value", 3}};
  CHECK(g.patch("a", "s", next));
  CHECK(eventually([&] { return node(g, "r")->last == 3; }));
  g.apply("a", {.nodes = {{"s", src(3)}, {"r", rel("s")}}, .holds = {{"r"}}}); // known to the plan
  CHECK(!g.patch("a", "r", Value::Object{{"tag", 1}}));
  CHECK(has(thrown([&] { g.patch("a", "s", Value::Object{{"typo", 1}}); }), "has no param `typo`"));
  CHECK(has(thrown([&] { g.patch("a", "s", Value::Object{{"value", -1}}); }), "must not be negative"));
  CHECK(has(thrown([&] { g.patch("b", "s", next); }), "not declared by b") || !g.patch("b", "s", next));
  g.apply("b", {.nodes = {{"s", src(3)}}});
  CHECK(!g.patch("a", "s", Value::Object{{"value", 4}}));
  g.apply("a", {});
  g.apply("b", {});
  take();
}

// `report` and `find` from other threads while nodes come and go.
void concurrent() {
  Engine g;
  std::atomic<bool> stop{false};
  std::atomic<int> reports{0}, finds{0};
  std::thread reporting([&] {
    while (!stop) {
      for (const auto &row : g.report())
        CHECK(!row.kind.empty());
      reports++;
    }
  });
  std::thread finding([&] {
    while (!stop)
      if (const auto found = g.find("r"))
        finds += !found->id.empty();
  });
  for (int i = 0; i < 300; ++i)
    g.apply("a", i % 5 ? Description{.nodes = {{"s", src(1)}, {"r", rel("s", {{"tag", i}})}}, .holds = {{"r"}}}
                       : Description{});
  CHECK(eventually([&] { return reports > 10; }));
  stop = true;
  reporting.join();
  finding.join();
  CHECK(finds > 0);
  g.apply("a", {});
  take();
}

void rings() {
  Engine g;
  auto applied = g.apply("a", {.nodes = {{"s", src(1, true)}, {"r", rel("s")}}});
  CHECK(!applied["s"].shmName.empty() && applied["r"].shmName.empty());
  auto &hub = Pipe::PipeHub::instance();
  CHECK(has(thrown([&] { hub.publisher("r")->connect(); }), "has no ring to read"));
  CHECK(has(thrown([&] { hub.drop("s"); }), "graph node's output"));
  hub.publisher("s")->connect(60);
  CHECK(eventually([&] { return node(g, "s")->last == 1; }));
  const auto old = g.find("s")->output;
  applied = g.apply("a", {.nodes = {{"s", src(1)}}});
  CHECK(old->isClosed() && applied["s"].epoch == old->epoch() + 1 && applied["s"].shmName.empty());
  // The reader of the old ring leaves without touching the new pipe.
  CHECK(hub.disconnect("s", old->epoch(), 60) == 0);
  g.apply("a", {});
  CHECK(hub.list().empty());
}

void drawn() {
  Engine g;
  Description d{.nodes = {{"dev", {"test-device", {}, {}}}, {"s", src(1)}},
                .holds = {{"s", 0, "rec", "left"}},
                .labels = {{"dev", "L"}}};
  d.services["rec"] = {.kind = "recorder", .transport = "sink"};
  g.apply("a", std::move(d));
  const auto rows = g.report();
  CHECK(rows.size() == 3 && rows[0].label == "L" && rows[0].transport == "native");
  CHECK(rows[1].holds.size() == 1 && rows[1].output->consumers() == 1);
  CHECK(rows[2].id == "rec" && rows[2].inputs.size() == 1 && rows[2].inputs[0].from == "s" &&
        rows[2].inputs[0].port == "left");
  g.apply("a", {});
}

// Nodes are replaced and torn down under running producers.
void churn() {
  Engine g;
  for (int i = 0; i < 400; ++i) {
    g.apply("a", {.nodes = {{"s", src(i % 100)}, {"r", rel("s", {{"tag", i % 3}})}, {"q", rel("r")}},
                  .holds = {{"r"}, {"q"}}});
    if (i % 7 == 0)
      g.apply("a", {});
  }
  g.apply("a", {});
  CHECK(alive == 0 && Pipe::PipeHub::instance().list().empty());
}

} // namespace

int main() {
  reconcile();
  allOrNothing();
  ownership();
  handOver();
  formats();
  patches();
  concurrent();
  rings();
  drawn();
  churn();
  std::puts("stream graph: ok");
}
