// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Aravis.attachBrick(kind, pipeId, { inputs, params })
// Aravis.setBrickParams(pipeId, params)
// Aravis.detachBrick(pipeId)

#include <algorithm>
#include <cmath>
#include <map>

#include <Topology.h>
#include <napi-helper.h>

#include "Brick.h"
#include "TestSource.h"

using namespace Napi;

namespace Arv {

namespace {

std::mutex g_mutex;
struct Entry {
  Brick::Ptr brick;
  napi_env env;
};
// Environment cleanup destroys entries while dependent registries are live.
auto &g_bricks = *new std::map<std::string, Entry>();
std::vector<std::string> g_order; // attach order, for newest-first shutdown

using Factory = Brick::Ptr (*)(const BrickAttach &);
const std::map<std::string, Factory> kFactories = {
    {"convert", makeConvertBrick}, {"raw", makeRawBrick},
    {"raw12p", makeRaw12pBrick},
    {"undistort", makeUndistortBrick}, {"fovea", makeFoveaBrick},
    {"scale", makeScaleBrick},         {"heatmap", makeHeatmapBrick},
    {"stereo", makeStereoBrick},       {"composite", makeCompositeBrick},
    {"compress", makeCompressBrick},
    {"alternating", makeAlternatingBrick},
    {"raster-stack", makeRasterStackBrick},
};

Brick::Ptr take(const std::string &id) {
  std::scoped_lock lock(g_mutex);
  auto it = g_bricks.find(id);
  if (it == g_bricks.end())
    return nullptr;
  auto brick = std::move(it->second.brick);
  g_bricks.erase(it);
  g_order.erase(std::remove(g_order.begin(), g_order.end(), id),
                g_order.end());
  return brick;
}

Napi::Object inputType(Env env, const Brick::Input &in) {
  if (!in.schema.empty()) {
    auto type = Napi::Object::New(env);
    type.Set("kind", String::New(env, "analysis"));
    type.Set("schema", String::New(env, in.schema));
    return type;
  }
  if (!in.pixelFormat.empty())
    return Topology::frameType(env, in.pixelFormat, in.dtype);
  auto &hub = Pipe::PipeHub::instance();
  if (hub.sink(in.from)) {
    const auto &spec = hub.publisher(in.from).spec();
    return Topology::frameType(env, spec.pixelFormat, spec.dtype);
  }
  return Topology::frameType(env, "RGBA8", "U8");
}

} // namespace

bool readNumber(const Napi::Object &o, const char *key, double &out) {
  if (!o.Has(key) || o.Get(key).IsUndefined())
    return false;
  const auto value = o.Get(key);
  if (!value.IsNumber())
    throw std::invalid_argument(std::string("`") + key + "` must be a number");
  const double v = value.As<Napi::Number>().DoubleValue();
  if (!std::isfinite(v))
    throw std::invalid_argument(std::string("`") + key + "` must be finite");
  out = v;
  return true;
}

FrameSource BrickAttach::input(size_t i) const {
  if (i >= inputs.size())
    throw std::invalid_argument(id + ": missing input " + std::to_string(i));
  if (auto source = Bricks::frameSource(inputs[i]))
    return source;
  throw std::invalid_argument(id + ": no frame producer on " + inputs[i]);
}

namespace Bricks {

void add(napi_env env, Brick::Ptr brick) {
  const auto &id = brick->id;
  auto &hub = Pipe::PipeHub::instance();
  remove(id);
  {
    std::scoped_lock lock(g_mutex);
    g_bricks.emplace(id, Entry{brick, env});
    g_order.push_back(id);
  }
  std::weak_ptr<Brick> weak = brick;
  try {
    hub.setConsumerGate(id, [weak](bool active) {
      if (auto b = weak.lock())
        b->gate(active);
    });
  } catch (...) {
    remove(id);
    throw;
  }
}

bool remove(const std::string &id) {
  auto brick = take(id);
  if (!brick)
    return false;
  auto &hub = Pipe::PipeHub::instance();
  if (hub.sink(id)) // dropping a pipe already fired its gate off
    hub.setConsumerGate(id, nullptr);
  brick->detach();
  return true;
}

Brick::Ptr find(const std::string &id) {
  std::scoped_lock lock(g_mutex);
  auto it = g_bricks.find(id);
  return it != g_bricks.end() ? it->second.brick : nullptr;
}

std::shared_ptr<PortPipe::InPort> inPort(const std::string &pipeId, const std::string &name) {
  const auto brick = find(pipeId);
  if (!brick)
    throw std::invalid_argument("no brick on pipe " + pipeId);
  auto port = brick->inPort(name);
  if (!port)
    throw std::invalid_argument("the " + brick->kind + " brick on " + pipeId + " has no " +
                                name + " port");
  return port;
}

FrameSource frameSource(const std::string &id) {
  if (auto brick = find(id))
    if (auto frames = brick->frames())
      return frames;
  return Testing::findSource(id);
}

void appendReports(Env env, Array &rows, std::set<std::string> &seen) {
  std::vector<Brick::Ptr> bricks;
  {
    std::scoped_lock lock(g_mutex);
    for (const auto &id : g_order)
      bricks.push_back(g_bricks.at(id).brick);
  }
  for (const auto &b : bricks) {
    auto row = Topology::node(env, b->id, b->kind, "native");
    for (const auto &in : b->inputs)
      Topology::addInput(env, row, in.from, in.port, inputType(env, in),
                         in.lossy);
    Topology::decoratePipe(env, row, b->id);
    row.Set("stats", meterSnapshotToJs(env, b->probe()));
    const auto status = b->status();
    row.Set("state", String::New(env, stateName(status.state)));
    if (status.state == StreamState::Failed)
      row.Set("error", String::New(env, status.reason));
    rows.Set(rows.Length(), row);
    seen.insert(b->id);
  }
}

void shutdown(napi_env env) {
  std::vector<std::string> ids;
  {
    std::scoped_lock lock(g_mutex);
    for (auto it = g_order.rbegin(); it != g_order.rend(); ++it)
      if (g_bricks.at(*it).env == env)
        ids.push_back(*it);
  }
  for (const auto &id : ids)
    remove(id);
}

static FN(attachBrick) {
  auto env = info.Env();
  try {
    const auto kind = info[0].As<String>().Utf8Value();
    const auto id = info[1].As<String>().Utf8Value();
    auto factory = kFactories.find(kind);
    JS_ASSERT(factory != kFactories.end(), TypeError,
              "attachBrick: unknown kind " + kind, env.Undefined());
    auto &hub = Pipe::PipeHub::instance();
    JS_ASSERT(hub.sink(id) != nullptr, Error,
              "attachBrick: unknown pipe " + id, env.Undefined());
    const auto opts = info[2].IsObject() ? info[2].As<Napi::Object>() : Napi::Object::New(env);
    BrickAttach a{id, {}, Napi::Object::New(env), opts.Get("camera"), hub.publisher(id).spec()};
    if (opts.Has("inputs")) {
      JS_ASSERT(opts.Get("inputs").IsArray(), TypeError,
                "attachBrick: inputs must be an array", env.Undefined());
      auto inputs = opts.Get("inputs").As<Array>();
      for (uint32_t i = 0; i < inputs.Length(); i++) {
        const auto input = inputs.Get(i);
        JS_ASSERT(input.IsString(), TypeError,
                  "attachBrick: input ids must be strings", env.Undefined());
        const auto source = input.As<String>().Utf8Value();
        JS_ASSERT(source != id, TypeError,
                  "attachBrick: a brick cannot be its own input", env.Undefined());
        a.inputs.push_back(std::move(source));
      }
    }
    if (opts.Has("params") && opts.Get("params").IsObject())
      a.params = opts.Get("params").As<Napi::Object>();
    add(env, factory->second(a));
    return Boolean::New(env, true);
  }
  JS_EXCEPT(env.Undefined())
}

static FN(setBrickParams) {
  auto env = info.Env();
  try {
    auto brick = find(info[0].As<String>().Utf8Value());
    if (!brick)
      return Boolean::New(env, false);
    JS_ASSERT(info[1].IsObject(), TypeError,
              "setBrickParams: params object required", env.Undefined());
    brick->setParams(info[1].As<Napi::Object>());
    return Boolean::New(env, true);
  }
  JS_EXCEPT(env.Undefined())
}

static FN(detachBrick) {
  auto env = info.Env();
  try {
    JS_ASSERT(info[0].IsString(), TypeError,
              "detachBrick: pipeId (string) required", env.Undefined());
    return Boolean::New(env, remove(info[0].As<String>().Utf8Value()));
  }
  JS_EXCEPT(env.Undefined())
}

void exportTo(Env env, Napi::Object &aravis) {
  aravis.Set("attachBrick", Function::New<attachBrick>(env, "attachBrick"));
  aravis.Set("setBrickParams",
             Function::New<setBrickParams>(env, "setBrickParams"));
  aravis.Set("detachBrick", Function::New<detachBrick>(env, "detachBrick"));
}

} // namespace Bricks
} // namespace Arv
