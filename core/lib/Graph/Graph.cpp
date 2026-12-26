// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.

#include "Graph.h"

#include <algorithm>
#include <cmath>
#include <ranges>
#include <set>
#include <stdexcept>

namespace Graph {

namespace {

std::map<std::string, Kind> &kinds() {
  static auto &all = *new std::map<std::string, Kind>();
  return all;
}

[[noreturn]] void reject(const std::string &id, const std::string &why) {
  throw std::invalid_argument("graph: " + id + " " + why);
}

const Kind &kindOf(const std::string &id, const NodeSpec &spec) {
  const auto it = kinds().find(spec.kind);
  if (it == kinds().end())
    reject(id, "has the unknown kind " + spec.kind);
  return it->second;
}

// Names, arity and presence; a value's own rules are the kind's.
void checkSpec(const std::string &id, const NodeSpec &spec) {
  const auto &kind = kindOf(id, spec);
  if (spec.inputs.size() < kind.needs() || spec.inputs.size() > kind.ports.size())
    reject(id, "(" + spec.kind + ") takes " + std::to_string(kind.ports.size()) + " inputs, not " +
                   std::to_string(spec.inputs.size()));
  if (spec.output.has_value() != kind.output)
    reject(id, std::string("(") + spec.kind + (kind.output ? ") needs an output" : ") has no output"));
  if (spec.expose && !kind.output)
    reject(id, "has nothing to expose");
  if (spec.output && spec.output->bytesPerFrame == 0)
    reject(id, "has an output without bytesPerFrame");
  for (const auto &[name, value] : spec.params.fields())
    if (value.present() &&
        std::ranges::none_of(kind.params, [&](const Param &p) { return p.name == name; }))
      reject(id, "(" + spec.kind + ") has no param `" + name + "`");
  for (const auto &param : kind.params)
    if (!param.optional && !spec.params[param.name].present())
      reject(id, "(" + spec.kind + ") needs the param `" + param.name + "`");
}

// Whether input `i` of `spec` can read what `source` gives; unknown passes.
void checkFormat(const std::string &id, const NodeSpec &spec, size_t i, const NodeSpec &source) {
  const auto &port = kindOf(id, spec).ports[i];
  const auto gives = source.output ? source.output->pixelFormat : kindOf(spec.inputs[i], source).emits;
  if (port.accepts.empty() || gives.empty() || std::ranges::count(port.accepts, gives))
    return;
  std::string accepts;
  for (const auto &format : port.accepts)
    accepts += (accepts.empty() ? "" : ", ") + format;
  reject(id, "(" + spec.kind + ") reads " + accepts + " as `" + port.name + "`, not the " + gives +
                 " of " + spec.inputs[i]);
}

// Whether the running node can go on as `next`, whose params may differ.
bool sameShape(const NodeSpec &running, const NodeSpec &next, const Kind &kind) {
  const auto kept = std::ranges::equal(running.inputs | std::views::take(kind.needs()), next.inputs | std::views::take(kind.needs()));
  return running.kind == next.kind && kept &&
         running.output == next.output && running.expose == next.expose;
}

std::vector<Node::Edge> edgesOf(const Kind &kind, const std::vector<std::string> &inputs) {
  std::vector<Node::Edge> edges;
  for (const auto &input : inputs)
    edges.push_back({input, kind.ports[edges.size()].name});
  return edges;
}

// Producers before consumers; a cycle throws.
std::vector<std::string> sorted(const std::map<std::string, const NodeSpec *> &nodes) {
  std::vector<std::string> order;
  std::map<std::string, bool> done; // false while its inputs are being visited
  std::function<void(const std::string &)> visit = [&](const std::string &id) {
    const auto [it, fresh] = done.emplace(id, false);
    if (!fresh) {
      if (!it->second)
        reject(id, "is part of a cycle");
      return;
    }
    for (const auto &input : nodes.at(id)->inputs)
      visit(input);
    done[id] = true;
    order.push_back(id);
  };
  for (const auto &[id, spec] : nodes)
    visit(id);
  return order;
}

template <class F> void quietly(F &&step) noexcept {
  try {
    step();
  } catch (...) {
  }
}

void retire(const Node::Ptr &node) noexcept {
  quietly([&] {
    if (node->output)
      node->output->setConsumerGate(nullptr);
  });
  quietly([&] { node->detach(); });
  quietly([&] {
    if (node->output)
      node->output->close();
  });
}

} // namespace

Node::Node(const Build &a, std::vector<Edge> edges)
    : id(a.id), kind(a.kind.name), inputs([&] {
        for (size_t i = edges.size(); i < a.inputs.size(); ++i)
          edges.push_back({a.inputs[i]->id, a.kind.ports[i].name});
        return std::move(edges);
      }()),
      output(a.output) {}

void Node::checkHandOver(Node &next) {
  if (output && output->recorded() && !(next.output && next.output->spec() == output->spec()))
    reject(id, "is being recorded and cannot change its format");
}

void Node::handOver(Node &next) {
  if (output && next.output)
    output->moveRecordTaps(*next.output);
}

Kind::Add::Add(Kind kind) {
  auto name = kind.name;
  if (!kinds().emplace(name, std::move(kind)).second)
    throw std::logic_error("graph kind " + name + " is registered twice");
}

const std::map<std::string, Kind> &Kind::all() { return kinds(); }

Engine &Engine::instance() {
  static auto &engine = *new Engine; // environment cleanup empties it
  return engine;
}

// What one `apply` changes, worked out before anything changes.
struct Engine::Plan {
  std::map<std::string, const NodeSpec *> nodes; // the graph afterwards
  std::vector<std::string> order;
  std::vector<std::string> gone;                 // consumers first
  std::set<std::string> replace;                 // built anew, new ids included
  std::vector<std::string> patch;                // params only
  std::vector<std::string> follow;               // reads a replaced input on
  std::vector<Hold> take, drop;                  // on nodes that stay

  std::map<std::string, Live> built;
  std::vector<std::string> patched;
  std::vector<std::pair<Pipe::Publisher::Ptr, double>> taken;
};

Engine::Plan Engine::plan(const std::string &owner, const Description &next) const {
  Plan plan;
  std::vector<Hold> holds = next.holds, before;
  if (const auto it = owners_.find(owner); it != owners_.end())
    before = it->second.holds;

  // A node is named by an owner, or stays because something still reads it.
  std::map<std::string, std::string> namedBy;
  const auto name = [&](const std::string &by, const Description &description) {
    for (const auto &[id, spec] : description.nodes) {
      const auto [it, fresh] = plan.nodes.emplace(id, &spec);
      if (!fresh && !(*it->second == spec))
        reject(id, "is declared differently by " + namedBy[id] + " and " + by);
      namedBy.emplace(id, by);
    }
  };
  for (const auto &[other, description] : owners_)
    if (other != owner) {
      name(other, description);
      holds.insert(holds.end(), description.holds.begin(), description.holds.end());
    }
  name(owner, next);
  std::vector<std::string> reads;
  for (const auto &[id, spec] : plan.nodes)
    reads.insert(reads.end(), spec->inputs.begin(), spec->inputs.end());
  for (const auto &hold : holds)
    reads.push_back(hold.pipe);
  while (!reads.empty()) {
    const auto id = std::move(reads.back());
    reads.pop_back();
    if (plan.nodes.contains(id))
      continue;
    const auto it = live_.find(id);
    if (it == live_.end())
      reject(id, "is read but is no node");
    plan.nodes.emplace(id, &it->second.spec);
    reads.insert(reads.end(), it->second.spec.inputs.begin(), it->second.spec.inputs.end());
  }

  for (const auto &[id, spec] : next.nodes)
    checkSpec(id, spec);
  for (const auto &hold : next.holds) {
    const auto &spec = *plan.nodes.at(hold.pipe);
    if (!spec.output)
      reject(hold.pipe, "has no output to hold");
    if (!(hold.maxHz >= 0))
      reject(hold.pipe, "is held at a rate below 0");
    if (hold.maxHz > Pipe::NO_RING && !spec.expose)
      reject(hold.pipe, "is held at a ring rate without `expose`");
  }

  plan.order = sorted(plan.nodes);
  for (const auto &id : plan.order) {
    const auto &spec = *plan.nodes.at(id);
    for (size_t i = 0; i < spec.inputs.size(); ++i)
      checkFormat(id, spec, i, *plan.nodes.at(spec.inputs[i]));
  }
  const auto readsOn = [&](const Kind &kind, const std::string &input) {
    if (!kind.follows)
      return !plan.replace.contains(input);
    const auto it = live_.find(input);
    return it != live_.end() && it->second.spec.output == plan.nodes.at(input)->output;
  };
  for (const auto &id : plan.order) {
    const auto &spec = *plan.nodes.at(id);
    const auto &kind = kindOf(id, spec);
    const auto it = live_.find(id);
    const bool rewired = it != live_.end() && it->second.spec.inputs != spec.inputs;
    const bool moved = rewired || std::ranges::any_of(
        spec.inputs, [&](const auto &input) { return plan.replace.contains(input); });
    const bool retuned = it != live_.end() && !(it->second.spec.params == spec.params);
    if (it == live_.end() || !sameShape(it->second.spec, spec, kind) || (retuned && !kind.live) ||
        (moved && !std::ranges::all_of(spec.inputs | std::views::take(kind.needs()),
                                       [&](const auto &input) { return readsOn(kind, input); }))) {
      plan.replace.insert(id);
      continue;
    }
    if (retuned)
      plan.patch.push_back(id);
    if (moved)
      plan.follow.push_back(id);
  }
  for (auto it = order_.rbegin(); it != order_.rend(); ++it)
    if (!plan.nodes.contains(*it) || plan.replace.contains(*it))
      plan.gone.push_back(*it);

  // A node built anew takes every hold on it; one that stays, only the change.
  std::vector<Hold> mine = next.holds;
  std::ranges::sort(mine);
  std::ranges::sort(before);
  std::ranges::set_difference(mine, before, std::back_inserter(plan.take));
  std::ranges::set_difference(before, mine, std::back_inserter(plan.drop));
  const auto rebuilt = [&](const Hold &hold) {
    return !plan.nodes.contains(hold.pipe) || plan.replace.contains(hold.pipe);
  };
  std::erase_if(plan.take, rebuilt);
  std::erase_if(plan.drop, rebuilt);
  for (const auto &hold : holds)
    if (plan.replace.contains(hold.pipe))
      plan.take.push_back(hold);
  return plan;
}

// Builds and starts everything new next to the running graph.
void Engine::build(Plan &plan) {
  const auto nodeAt = [&](const std::string &id) {
    const auto it = plan.built.find(id);
    return it != plan.built.end() ? it->second.node : live_.at(id).node;
  };
  try {
    for (const auto &id : plan.order) {
      if (!plan.replace.contains(id))
        continue;
      const auto &spec = *plan.nodes.at(id);
      const auto &kind = kindOf(id, spec);
      Build a{id, kind, spec.params, {}, nullptr};
      for (const auto &input : spec.inputs)
        a.inputs.push_back(nodeAt(input));
      if (spec.output) {
        auto output = *spec.output;
        output.id = id;
        output.ringDepth = spec.expose ? spec.expose->ringDepth : 0;
        a.output = Pipe::PipeHub::instance().create(output);
      }
      const auto node = kind.make(a);
      plan.built.emplace(id, Live{spec, node});
      if (node->output)
        node->output->setConsumerGate([weak = std::weak_ptr(node)](bool active) {
          if (const auto node = weak.lock())
            node->gate(active);
        });
    }
    for (const auto &[id, next] : plan.built)
      if (const auto it = live_.find(id); it != live_.end())
        it->second.node->checkHandOver(*next.node);
    for (const auto &id : plan.patch) {
      live_.at(id).node->setParams(plan.nodes.at(id)->params);
      plan.patched.push_back(id);
    }
    for (const auto &hold : plan.take) {
      const auto output = nodeAt(hold.pipe)->output;
      output->connect(hold.maxHz);
      plan.taken.emplace_back(output, hold.maxHz);
    }
  } catch (...) {
    for (auto it = plan.taken.rbegin(); it != plan.taken.rend(); ++it)
      quietly([&] { it->first->disconnect(it->second); });
    for (const auto &id : plan.patched)
      quietly([&] { live_.at(id).node->setParams(live_.at(id).spec.params); });
    for (auto it = plan.order.rbegin(); it != plan.order.rend(); ++it)
      if (const auto node = plan.built.find(*it); node != plan.built.end())
        retire(node->second.node);
    throw;
  }
}

// Nothing here can fail: the new nodes run, the old ones go.
void Engine::commit(const std::string &owner, Description next, Plan &plan) {
  auto &hub = Pipe::PipeHub::instance();
  for (const auto &hold : plan.drop)
    quietly([&] { live_.at(hold.pipe).node->output->disconnect(hold.maxHz); });
  for (const auto &id : plan.patch)
    live_.at(id).spec.params = plan.nodes.at(id)->params;
  for (const auto &id : plan.follow) {
    std::vector<Node::Ptr> inputs;
    for (const auto &input : plan.nodes.at(id)->inputs) {
      const auto next = plan.built.find(input);
      inputs.push_back(next == plan.built.end() ? live_.at(input).node : next->second.node);
    }
    auto &[spec, node] = live_.at(id);
    if (spec.inputs != plan.nodes.at(id)->inputs) {
      spec.inputs = plan.nodes.at(id)->inputs;
      node->inputs = edgesOf(kindOf(id, spec), spec.inputs);
    }
    quietly([&] { node->relink(inputs); });
  }
  for (const auto &id : plan.gone) {
    const auto node = live_.at(id).node;
    if (const auto next = plan.built.find(id); next != plan.built.end())
      quietly([&] { node->handOver(*next->second.node); });
    retire(node);
    if (node->output)
      hub.withdraw(node->output);
    std::scoped_lock lock(mutex_);
    live_.erase(id);
  }
  for (const auto &id : plan.order)
    if (const auto it = plan.built.find(id); it != plan.built.end()) {
      if (it->second.node->output)
        hub.install(it->second.node->output);
      std::scoped_lock lock(mutex_);
      live_.emplace(id, std::move(it->second));
    }
  order_ = std::move(plan.order);
  if (next.nodes.empty() && next.holds.empty() && next.services.empty() && next.labels.empty())
    owners_.erase(owner);
  else
    owners_[owner] = std::move(next);
}

std::map<std::string, Applied> Engine::apply(const std::string &owner, Description description) {
  std::scoped_lock lock(applying_);
  auto plan = this->plan(owner, description);
  build(plan);
  std::set<std::string> mine = plan.replace;
  for (const auto &[id, spec] : description.nodes)
    mine.insert(id);
  for (const auto &hold : description.holds)
    mine.insert(hold.pipe);
  commit(owner, std::move(description), plan);
  std::map<std::string, Applied> applied;
  for (const auto &id : mine) {
    const auto &output = live_.at(id).node->output;
    applied[id] = output ? Applied{output->epoch(), output->shmName()} : Applied{};
  }
  return applied;
}

Engine::Outcome Engine::check(const std::string &owner, const Description &next,
                              std::map<std::string, Description> owners, std::map<std::string, NodeSpec> live) {
  Engine dry;
  dry.owners_ = std::move(owners);
  for (auto &[id, spec] : live)
    dry.live_.emplace(id, Live{std::move(spec), nullptr});
  auto plan = dry.plan(owner, next);
  return {std::move(plan.order), {plan.replace.begin(), plan.replace.end()}};
}

bool Engine::patch(const std::string &owner, const std::string &id, const Value &params) {
  std::scoped_lock lock(applying_);
  NodeSpec *mine = nullptr;
  for (auto &[name, description] : owners_)
    if (const auto it = description.nodes.find(id); it != description.nodes.end()) {
      if (name != owner)
        return false;
      mine = &it->second;
    }
  if (!mine)
    reject(id, "is not declared by " + owner);
  if (!kindOf(id, *mine).live)
    return false;
  auto next = *mine;
  next.params = params;
  checkSpec(id, next);
  if (next == *mine)
    return true;
  auto &live = live_.at(id);
  live.node->setParams(params);
  live.spec.params = mine->params = params;
  return true;
}

Node::Ptr Engine::find(const std::string &id) const {
  std::scoped_lock lock(mutex_);
  const auto it = live_.find(id);
  return it == live_.end() ? nullptr : it->second.node;
}

bool Engine::owns(const std::string &owner) const {
  std::scoped_lock lock(applying_);
  return owners_.contains(owner);
}

std::vector<std::string> Engine::owners() const {
  std::scoped_lock lock(applying_);
  std::vector<std::string> names;
  for (const auto &[owner, description] : owners_)
    names.push_back(owner);
  return names;
}

std::vector<Row> Engine::report() const {
  std::scoped_lock lock(applying_);
  std::vector<Row> rows;
  std::map<std::string, size_t> at;
  for (const auto &id : order_) {
    const auto &node = live_.at(id).node;
    at[id] = rows.size();
    auto &row = rows.emplace_back();
    row.id = id;
    row.kind = node->kind;
    row.transport = node->output ? "pipe" : "native";
    row.inputs = node->inputs;
    row.output = node->output;
    if (const auto &emits = kinds().at(node->kind).emits; !emits.empty() && emits != "camera")
      row.emits = Node::Edge{.schema = emits};
    row.stats = node->probe();
    row.status = node->status();
  }
  for (const auto &[owner, description] : owners_) {
    for (const auto &[id, spec] : description.nodes)
      rows[at.at(id)].owners.push_back(owner);
    for (const auto &[id, service] : description.services) {
      const auto [it, fresh] = at.emplace(id, rows.size());
      if (fresh) {
        auto &row = rows.emplace_back();
        row.id = id;
        row.status.state.clear();
      }
      auto &row = rows[it->second];
      if (row.kind.empty()) {
        row.kind = service.kind;
        row.transport = service.transport;
        row.emits = service.output;
      }
      row.owners.push_back(owner);
      row.inputs.insert(row.inputs.end(), service.inputs.begin(), service.inputs.end());
    }
  }
  for (const auto &[owner, description] : owners_) {
    for (const auto &hold : description.holds) {
      rows[at.at(hold.pipe)].holds.push_back(hold);
      if (const auto by = at.find(hold.by); by != at.end())
        rows[by->second].inputs.push_back({.from = hold.pipe, .port = hold.port.empty() ? "in" : hold.port,
                                           .ring = hold.maxHz > Pipe::NO_RING});
    }
    for (const auto &[id, label] : description.labels)
      if (const auto it = at.find(id); it != at.end())
        rows[it->second].label = label;
  }
  return rows;
}

} // namespace Graph
