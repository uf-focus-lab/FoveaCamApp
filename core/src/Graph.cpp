// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The `core.Graph` namespace: the one place a description is read from JS and
// the running graph is written back to it.
// spec: docs/spec/orchestration/stream-graph.md

#include <set>

#include <Graph/Graph.h>
#include <GraphModule.h>
#include <napi-helper.h>

#include "Aravis/Camera.h"
#include "Dispatcher.h"
#include "PortPipe.h"

namespace Arv {

static Napi::Object statsToJs(Napi::Env env,
                              const std::vector<std::pair<std::string, Meter::StreamStat>> &v) {
  auto m = Napi::Object::New(env);
  for (const auto &[k, st] : v) {
    auto so = Napi::Object::New(env);
    so.Set("count", Napi::Number::New(env, static_cast<double>(st.count)));
    so.Set("ratePerSec", Napi::Number::New(env, st.ratePerSec));
    so.Set("maxIntervalMs", Napi::Number::New(env, st.maxIntervalMs));
    m.Set(k, so);
  }
  return m;
}
Napi::Value meterSnapshotToJs(Napi::Env env, const Meter::Snapshot &s) {
  auto o = Napi::Object::New(env);
  o.Set("name", Napi::String::New(env, s.name));
  // FULL `WorkloadSnapshot` schema (window + drops), matching Pipe.cpp's
  // `snapshotToObject` — the graph/profiler consume these rows through the
  // same typed path as pipe meters, so the `drops` object must be present. The
  // flat `uptimeMs`/`dropTotal` stay for the published tracker-probe d.ts.
  auto window = Napi::Object::New(env);
  window.Set("startedAt", Napi::Number::New(env, static_cast<double>(s.startedAtMs)));
  window.Set("snapshotAt", Napi::Number::New(env, static_cast<double>(s.snapshotAtMs)));
  window.Set("uptimeMs", Napi::Number::New(env, static_cast<double>(s.uptimeMs)));
  o.Set("window", window);
  o.Set("uptimeMs", Napi::Number::New(env, static_cast<double>(s.uptimeMs)));
  o.Set("utilization", Napi::Number::New(env, s.utilization));
  o.Set("busyMs", Napi::Number::New(env, s.busyMs));
  auto drops = Napi::Object::New(env);
  const double uptimeSec = static_cast<double>(s.uptimeMs) / 1000.0;
  drops.Set("total", Napi::Number::New(env, static_cast<double>(s.dropTotal)));
  drops.Set("ratePerSec",
            Napi::Number::New(env, uptimeSec > 0
                                       ? static_cast<double>(s.dropTotal) / uptimeSec
                                       : 0.0));
  drops.Set("byReason", Napi::Object::New(env));
  o.Set("drops", drops);
  o.Set("dropTotal", Napi::Number::New(env, static_cast<double>(s.dropTotal)));
  o.Set("inputs", statsToJs(env, s.inputs));
  o.Set("outputs", statsToJs(env, s.outputs));
  // FIFO-input queue metering: present ONLY for a brick whose meter recorded a
  // depth sample (the undistort FIFO chain); ABSENT for Leaky bricks so the
  // fold keeps its lossy/drops behavior.
  if (s.hasQueue) {
    auto q = Napi::Object::New(env);
    q.Set("depth", Napi::Number::New(env, static_cast<double>(s.queueDepth)));
    q.Set("highWater",
          Napi::Number::New(env, static_cast<double>(s.queueHighWater)));
    q.Set("capacity",
          Napi::Number::New(env, static_cast<double>(s.queueCapacity)));
    o.Set("queue", q);
  }
  if (s.dispatch.frames) {
    const auto copies = [&](Meter::CopyTo to) {
      const auto &stat = s.dispatch.copies[static_cast<uint32_t>(to)];
      auto c = Napi::Object::New(env);
      c.Set("count", Napi::Number::New(env, static_cast<double>(stat.count)));
      c.Set("bytes", Napi::Number::New(env, static_cast<double>(stat.bytes)));
      c.Set("ms", Napi::Number::New(env, stat.ms));
      return c;
    };
    auto d = Napi::Object::New(env);
    d.Set("frames", Napi::Number::New(env, static_cast<double>(s.dispatch.frames)));
    d.Set("taps", Napi::Number::New(env, static_cast<double>(s.dispatch.taps)));
    d.Set("totalMs", Napi::Number::New(env, s.dispatch.totalMs));
    d.Set("waitMs", Napi::Number::New(env, s.dispatch.waitMs));
    d.Set("tap", copies(Meter::CopyTo::Tap));
    d.Set("ring", copies(Meter::CopyTo::Ring));
    d.Set("record", copies(Meter::CopyTo::Record));
    o.Set("dispatch", d);
  }
  if (s.frameAge.count) {
    auto a = Napi::Object::New(env);
    a.Set("count", Napi::Number::New(env, static_cast<double>(s.frameAge.count)));
    a.Set("lastMs", Napi::Number::New(env, s.frameAge.lastMs));
    a.Set("meanMs", Napi::Number::New(env, s.frameAge.meanMs));
    a.Set("maxMs", Napi::Number::New(env, s.frameAge.maxMs));
    o.Set("frameAge", a);
  }
  return o;
}

} // namespace Arv

namespace Graph {

namespace {

using Napi::String, Napi::Number, Napi::Boolean, Napi::Array, Napi::Function;
using JsObject = Napi::Object;

[[noreturn]] void malformed(const std::string &what, const char *expected) {
  throw std::invalid_argument("graph: " + what + " must be " + expected);
}

// ---- values in ----------------------------------------------------------------

Tensor tensorIn(const Napi::TypedArray &array, const std::string &what) {
  static const std::map<napi_typedarray_type, Tensor::Type> types = {
      {napi_uint8_array, Tensor::Type::U8},   {napi_int8_array, Tensor::Type::I8},
      {napi_uint16_array, Tensor::Type::U16}, {napi_int16_array, Tensor::Type::I16},
      {napi_int32_array, Tensor::Type::I32},  {napi_float32_array, Tensor::Type::F32},
      {napi_float64_array, Tensor::Type::F64}};
  const auto type = types.find(array.TypedArrayType());
  if (type == types.end())
    malformed(what, "a typed array of 8 to 32-bit numbers or doubles");
  Tensor t;
  t.type = type->second;
  t.shape = array.Has("shape") ? convert<std::vector<int>>(array.Get("shape"))
                               : std::vector{static_cast<int>(array.ElementLength())};
  if (array.Has("channels"))
    t.channels = convert<int>(array.Get("channels"));
  if (t.channels < 1)
    malformed(what, "a tensor of at least 1 channel");
  size_t elements = static_cast<size_t>(t.channels);
  for (const int side : t.shape)
    elements *= static_cast<size_t>(std::max(0, side));
  if (elements != array.ElementLength())
    malformed(what, "as long as its shape and channels say");
  const auto *bytes = static_cast<const uint8_t *>(array.ArrayBuffer().Data()) + array.ByteOffset();
  t.bytes.assign(bytes, bytes + array.ByteLength());
  return t;
}

constexpr int DEEPEST = 16; // a cyclic object has no bottom

Value valueIn(const Napi::Value &value, const std::string &what, int depth = 0) {
  if (depth > DEEPEST)
    malformed(what, "plain data without cycles");
  if (value.IsUndefined() || value.IsNull())
    return {};
  if (value.IsBoolean())
    return value.As<Boolean>().Value();
  if (value.IsNumber())
    return value.As<Number>().DoubleValue();
  if (value.IsBigInt())
    return convert<int64_t>(value);
  if (value.IsString())
    return value.As<String>().Utf8Value();
  if (value.IsTypedArray())
    return tensorIn(value.As<Napi::TypedArray>(), what);
  if (value.IsArray()) {
    Value::Array out;
    const auto array = value.As<Array>();
    for (uint32_t i = 0; i < array.Length(); i++)
      out.push_back(valueIn(array.Get(i), what, depth + 1));
    return out;
  }
  if (!value.IsObject() || value.IsFunction())
    malformed(what, "plain data");
  Value::Object out;
  const auto object = value.As<JsObject>();
  const auto names = object.GetPropertyNames();
  for (uint32_t i = 0; i < names.Length(); i++) {
    const auto name = names.Get(i).As<String>().Utf8Value();
    if (auto field = valueIn(object.Get(name), what + "." + name, depth + 1); field.present())
      out.emplace(name, std::move(field));
  }
  return out;
}

// A native object goes by the param's declared type; everything else is data. A `dry`
// description is never built: anything stands in for the object.
Value paramIn(const Param &param, const Napi::Value &value, const std::string &what, bool dry) {
  if (param.type != "Camera" || value.IsUndefined())
    return valueIn(value, what);
  if (dry)
    return param.type;
  const auto camera = std::make_shared<Arv::Camera::Ptr>(convert<Arv::Camera::Ptr>(value));
  return Handle::of(camera, camera->get());
}

// ---- descriptions in ----------------------------------------------------------

JsObject objectIn(const Napi::Value &value, const std::string &what) {
  if (!value.IsObject() || value.IsArray())
    malformed(what, "an object");
  return value.As<JsObject>();
}

std::string textIn(const JsObject &o, const char *key, const std::string &what, bool required = true) {
  const auto value = o.Get(key);
  if (value.IsUndefined() && !required)
    return {};
  if (!value.IsString())
    malformed(what + "." + key, "a string");
  return value.As<String>().Utf8Value();
}

template <class F> void eachField(const JsObject &o, const char *key, const std::string &what, F &&read) {
  const auto value = o.Get(key);
  if (value.IsUndefined())
    return;
  const auto fields = objectIn(value, what);
  const auto names = fields.GetPropertyNames();
  for (uint32_t i = 0; i < names.Length(); i++) {
    const auto name = names.Get(i).As<String>().Utf8Value();
    read(name, fields.Get(name));
  }
}

template <class F> void eachItem(const JsObject &o, const char *key, const std::string &what, F &&read) {
  const auto value = o.Get(key);
  if (value.IsUndefined())
    return;
  if (!value.IsArray())
    malformed(what, "an array");
  const auto items = value.As<Array>();
  for (uint32_t i = 0; i < items.Length(); i++)
    read(items.Get(i));
}

// `known` guards against a misspelt field that would be ignored in silence.
void only(const JsObject &o, std::initializer_list<const char *> known, const std::string &what) {
  const auto names = o.GetPropertyNames();
  for (uint32_t i = 0; i < names.Length(); i++) {
    const auto name = names.Get(i).As<String>().Utf8Value();
    if (std::ranges::none_of(known, [&](const char *k) { return name == k; }))
      throw std::invalid_argument("graph: " + what + " has no field `" + name + "`");
  }
}

Pipe::PipeSpec outputIn(const Napi::Value &value, const std::string &what) {
  only(objectIn(value, what), {"pixelFormat", "dtype", "width", "height", "channels", "stride", "bytesPerFrame",
                               "maxWidth", "maxHeight", "maxBytes"}, what);
  const auto fields = valueIn(value, what);
  Pipe::PipeSpec spec;
  spec.pixelFormat = fields.text("pixelFormat").value_or("");
  spec.dtype = fields.text("dtype").value_or("U8");
  const auto count = [&](const char *key, auto &out) {
    if (const auto v = fields.integer(key)) {
      if (*v < 0)
        malformed(what + "." + key, "at least 0");
      out = static_cast<std::remove_reference_t<decltype(out)>>(*v);
    }
  };
  count("width", spec.width);
  count("height", spec.height);
  count("channels", spec.channels);
  count("stride", spec.stride);
  count("bytesPerFrame", spec.bytesPerFrame);
  count("maxWidth", spec.maxWidth);
  count("maxHeight", spec.maxHeight);
  count("maxBytes", spec.maxBytes);
  return spec;
}

// The `params` of `o` as the kind declares them.
Value paramsIn(const std::string &id, const std::string &kindName, const JsObject &o, bool dry = false) {
  const auto kind = Kind::all().find(kindName);
  Value::Object params;
  eachField(o, "params", id + ".params", [&](const std::string &name, const Napi::Value &param) {
    const auto what = id + "." + name;
    const Param *declared = nullptr;
    if (kind != Kind::all().end())
      for (const auto &p : kind->second.params)
        if (p.name == name)
          declared = &p;
    if (auto v = declared ? paramIn(*declared, param, what, dry) : valueIn(param, what); v.present())
      params.emplace(name, std::move(v));
  });
  return params;
}

NodeSpec nodeIn(const std::string &id, const Napi::Value &value, bool dry) {
  const auto o = objectIn(value, id);
  only(o, {"kind", "inputs", "params", "output", "expose"}, id);
  NodeSpec spec;
  spec.kind = textIn(o, "kind", id);
  eachItem(o, "inputs", id + ".inputs", [&](const Napi::Value &input) {
    if (!input.IsString())
      malformed(id + ".inputs", "node ids");
    spec.inputs.push_back(input.As<String>().Utf8Value());
  });
  spec.params = paramsIn(id, spec.kind, o, dry);
  if (const auto output = o.Get("output"); !output.IsUndefined())
    spec.output = outputIn(output, id + ".output");
  if (const auto expose = o.Get("expose"); !expose.IsUndefined()) {
    const auto ring = valueIn(objectIn(expose, id + ".expose"), id);
    const auto depth = ring.integer("ringDepth").value_or(ShmRing::SLOT_COUNT);
    if (depth < 2 || depth > 1024)
      malformed(id + ".expose.ringDepth", "from 2 through 1024");
    spec.expose = Expose{static_cast<uint32_t>(depth)};
  }
  return spec;
}

Hold holdIn(const Napi::Value &value) {
  const auto o = objectIn(value, "a hold");
  only(o, {"pipe", "maxHz", "by", "port"}, "a hold");
  Hold hold;
  hold.pipe = textIn(o, "pipe", "hold");
  if (const auto hz = o.Get("maxHz"); !hz.IsUndefined()) {
    if (!hz.IsNumber())
      malformed("hold.maxHz", "a number");
    hold.maxHz = hz.As<Number>().DoubleValue();
  }
  hold.by = textIn(o, "by", "hold", false);
  hold.port = textIn(o, "port", "hold", false);
  return hold;
}

void typeIn(const Napi::Value &value, const std::string &what, Node::Edge &edge) {
  const auto type = objectIn(value, what);
  const auto kind = textIn(type, "kind", what);
  if (kind == "frame") {
    edge.pixelFormat = textIn(type, "pixelFormat", what);
    edge.dtype = textIn(type, "dtype", what);
  } else {
    edge.schema = kind == "analysis" ? textIn(type, "schema", what) : kind;
  }
}

Service serviceIn(const std::string &id, const Napi::Value &value) {
  const auto o = objectIn(value, id);
  only(o, {"kind", "transport", "inputs", "output"}, id);
  Service service;
  service.kind = textIn(o, "kind", id, false);
  if (auto transport = textIn(o, "transport", id, false); !transport.empty())
    service.transport = std::move(transport);
  eachItem(o, "inputs", id + ".inputs", [&](const Napi::Value &item) {
    const auto input = objectIn(item, id + ".inputs");
    Node::Edge edge;
    edge.from = textIn(input, "from", id);
    edge.port = textIn(input, "port", id);
    typeIn(input.Get("type"), id + "." + edge.port, edge);
    if (const auto lossy = input.Get("lossy"); !lossy.IsUndefined())
      edge.lossy = lossy.ToBoolean().Value() ? 1 : 0;
    service.inputs.push_back(std::move(edge));
  });
  if (const auto output = o.Get("output"); !output.IsUndefined() && !output.IsNull()) {
    service.output.emplace();
    typeIn(output, id + ".output", *service.output);
  }
  return service;
}

Description descriptionIn(const Napi::Value &value, bool dry = false) {
  const auto o = objectIn(value, "a description");
  only(o, {"nodes", "holds", "services", "labels"}, "a description");
  Description d;
  eachField(o, "nodes", "nodes", [&](const std::string &id, const Napi::Value &node) {
    d.nodes.emplace(id, nodeIn(id, node, dry));
  });
  eachItem(o, "holds", "holds", [&](const Napi::Value &hold) { d.holds.push_back(holdIn(hold)); });
  eachField(o, "services", "services", [&](const std::string &id, const Napi::Value &service) {
    d.services.emplace(id, serviceIn(id, service));
  });
  eachField(o, "labels", "labels", [&](const std::string &id, const Napi::Value &label) {
    d.labels.emplace(id, label.ToString().Utf8Value());
  });
  return d;
}

// ---- the running graph out ----------------------------------------------------

JsObject typeOut(Napi::Env env, const Node::Edge &edge) {
  auto type = JsObject::New(env);
  if (edge.schema.empty()) {
    type.Set("kind", "frame");
    type.Set("pixelFormat", edge.pixelFormat);
    type.Set("dtype", edge.dtype);
  } else if (edge.schema == "track" || edge.schema == "detect") {
    type.Set("kind", edge.schema);
  } else {
    type.Set("kind", "analysis");
    type.Set("schema", edge.schema);
  }
  return type;
}

Node::Edge typeOf(const Pipe::PipeSpec &spec) {
  Node::Edge type;
  type.pixelFormat = spec.pixelFormat;
  type.dtype = spec.dtype;
  return type;
}

JsObject pipeOut(Napi::Env env, const Pipe::Publisher &output, const std::vector<Hold> &holds) {
  auto pipe = JsObject::New(env);
  pipe.Set("consumers", Number::New(env, output.consumers()));
  pipe.Set("bytesTotal", Number::New(env, static_cast<double>(output.bytesTotal())));
  auto readers = Array::New(env);
  for (const auto &hold : holds) {
    if (hold.by.empty())
      continue;
    auto reader = JsObject::New(env);
    reader.Set("by", hold.by);
    reader.Set("maxHz", Number::New(env, hold.maxHz));
    readers.Set(readers.Length(), reader);
  }
  pipe.Set("readers", readers);
  return pipe;
}

// Engine rows, the ports natively piped between nodes (in place of a declared
// input they realise), and the pipes JS advertised itself.
Napi::Value reportOut(Napi::Env env) {
  auto rows = Engine::instance().report();
  std::map<std::string, size_t> at;
  for (size_t i = 0; i < rows.size(); ++i)
    at[rows[i].id] = i;
  const auto rowOf = [&](const std::string &id) -> Row & {
    const auto [it, fresh] = at.emplace(id, rows.size());
    if (fresh) {
      rows.emplace_back().id = id;
      rows.back().transport = "native";
    }
    return rows[it->second];
  };
  std::map<std::pair<std::string, size_t>, PortPipe::LinkStats> queues;
  std::map<std::string, std::set<std::pair<std::string, std::string>>> linked;
  std::map<std::string, size_t> declared;
  for (const auto &link : PortPipe::links()) {
    auto &row = rowOf(link.to);
    declared.emplace(link.to, row.inputs.size());
    linked[link.to].emplace(link.from, link.port);
    if (link.lossless)
      queues[{link.to, row.inputs.size()}] = link.stats;
    row.inputs.push_back({link.from, link.port, link.lossless ? 0 : 1, {}, {}, link.tag});
  }
  auto &hub = Pipe::PipeHub::instance();
  for (const auto &entry : hub.list())
    if (!at.contains(entry.id)) {
      auto &row = rowOf(entry.id);
      row.kind = "pipe";
      row.transport = "pipe";
      row.output = hub.shared(entry.id);
      row.stats = row.output->probe();
    }

  const auto runsJs = [&](const std::string &id) {
    const auto it = at.find(id);
    return it != at.end() && (rows[it->second].transport == "js" || rows[it->second].transport == "worker");
  };
  auto out = Array::New(env, rows.size());
  for (size_t i = 0; i < rows.size(); ++i) {
    const auto &row = rows[i];
    auto o = JsObject::New(env);
    o.Set("id", row.id);
    o.Set("kind", row.kind);
    o.Set("transport", row.transport);
    o.Set("owners", convert(env, row.owners));
    if (!row.label.empty())
      o.Set("label", row.label);
    auto inputs = Array::New(env);
    auto drawn = linked[row.id];
    const auto count = declared.emplace(row.id, row.inputs.size()).first->second;
    for (size_t k = 0; k < row.inputs.size(); ++k) {
      auto edge = row.inputs[k];
      if (k < count && !drawn.emplace(edge.from, edge.port).second)
        continue;
      if (edge.schema.empty() && edge.pixelFormat.empty()) {
        const auto from = at.find(edge.from);
        const auto *output = from == at.end() ? nullptr : rows[from->second].output.get();
        const auto type = output ? typeOf(output->spec()) : Node::Edge{{}, {}, -1, "RGBA8", "U8"};
        edge.pixelFormat = type.pixelFormat;
        edge.dtype = type.dtype;
      }
      auto input = JsObject::New(env);
      input.Set("from", edge.from);
      input.Set("port", edge.port);
      input.Set("type", typeOut(env, edge));
      input.Set("transport", edge.ring ? "ring" : runsJs(row.id) || runsJs(edge.from) ? "js" : "native");
      if (edge.lossy >= 0)
        input.Set("lossy", edge.lossy != 0);
      if (const auto queue = queues.find({row.id, k}); queue != queues.end()) {
        auto q = JsObject::New(env);
        q.Set("highWater", Number::New(env, static_cast<double>(queue->second.highWater)));
        q.Set("capacity", Number::New(env, static_cast<double>(queue->second.capacity)));
        input.Set("queue", q);
      }
      inputs.Set(inputs.Length(), input);
    }
    o.Set("inputs", inputs);
    if (row.output) {
      o.Set("output", typeOut(env, typeOf(row.output->spec())));
      o.Set("epoch", Number::New(env, row.output->epoch()));
      o.Set("pipe", pipeOut(env, *row.output, row.holds));
    } else {
      o.Set("output", row.emits ? Napi::Value(typeOut(env, *row.emits)) : env.Null());
    }
    if (row.stats)
      o.Set("stats", Arv::meterSnapshotToJs(env, *row.stats));
    if (!row.status.state.empty())
      o.Set("state", row.status.state);
    if (!row.status.error.empty())
      o.Set("error", row.status.error);
    out.Set(static_cast<uint32_t>(i), o);
  }
  return out;
}

// ---- functions ----------------------------------------------------------------

auto &g_envs = *new std::map<std::string, napi_env>(); // owner → the env it lives in
std::mutex g_envsMutex;

FN(apply) {
  auto env = info.Env();
  try {
    if (!info[0].IsString())
      malformed("the owner", "a string");
    const auto owner = info[0].As<String>().Utf8Value();
    {
      std::scoped_lock lock(g_envsMutex);
      const auto it = g_envs.find(owner);
      if (it != g_envs.end() && it->second != static_cast<napi_env>(env))
        throw std::invalid_argument("graph: owner " + owner + " belongs to another thread");
    }
    const auto applied = Engine::instance().apply(owner, descriptionIn(info[1]));
    {
      std::scoped_lock lock(g_envsMutex);
      if (Engine::instance().owns(owner))
        g_envs[owner] = env;
      else
        g_envs.erase(owner);
    }
    auto out = JsObject::New(env);
    for (const auto &[id, node] : applied) {
      auto o = JsObject::New(env);
      o.Set("epoch", Number::New(env, node.epoch));
      if (!node.shmName.empty())
        o.Set("shmName", node.shmName);
      out.Set(id, o);
    }
    return out;
  }
  JS_EXCEPT(env.Undefined())
}

// check(owner, description, { owners, nodes }) -> { order, replaced }
FN(checkJs) {
  auto env = info.Env();
  try {
    const auto running = objectIn(info[2], "the running graph");
    std::map<std::string, Description> owners;
    std::map<std::string, NodeSpec> live;
    eachField(running, "owners", "owners", [&](const std::string &owner, const Napi::Value &description) {
      owners.emplace(owner, descriptionIn(description, true));
    });
    eachField(running, "nodes", "nodes", [&](const std::string &id, const Napi::Value &node) {
      live.emplace(id, nodeIn(id, node, true));
    });
    const auto outcome = Engine::check(info[0].As<String>().Utf8Value(), descriptionIn(info[1], true),
                                       std::move(owners), std::move(live));
    auto out = JsObject::New(env);
    out.Set("order", convert(env, outcome.order));
    out.Set("replaced", convert(env, outcome.replaced));
    return out;
  }
  JS_EXCEPT(env.Undefined())
}

FN(patch) {
  auto env = info.Env();
  try {
    const auto owner = info[0].As<String>().Utf8Value(), id = info[1].As<String>().Utf8Value();
    const auto node = Engine::instance().find(id);
    if (!node)
      throw std::invalid_argument("graph: " + id + " is no node");
    auto fields = JsObject::New(env);
    fields.Set("params", info[2]);
    return Boolean::New(env, Engine::instance().patch(owner, id, paramsIn(id, node->kind, fields)));
  }
  JS_EXCEPT(env.Undefined())
}

Napi::Value valueOut(Napi::Env env, const Value &value) {
  return value.visit([&]<class T>(const T &v) -> Napi::Value {
    if constexpr (std::is_same_v<T, bool>) {
      return Boolean::New(env, v);
    } else if constexpr (std::is_same_v<T, double>) {
      return Number::New(env, v);
    } else if constexpr (std::is_same_v<T, int64_t>) {
      return Napi::BigInt::New(env, v);
    } else if constexpr (std::is_same_v<T, std::string>) {
      return String::New(env, v);
    } else if constexpr (std::is_same_v<T, Value::Array>) {
      auto out = Array::New(env, v.size());
      for (uint32_t i = 0; i < v.size(); i++)
        out.Set(i, valueOut(env, v[i]));
      return out;
    } else if constexpr (std::is_same_v<T, Value::Object>) {
      auto out = JsObject::New(env);
      for (const auto &[name, field] : v)
        out.Set(name, valueOut(env, field));
      return out;
    } else if constexpr (std::is_same_v<T, Tensor>) {
      if (v.type != Tensor::Type::U8)
        return env.Null();
      auto out = Napi::Uint8Array::New(env, v.bytes.size());
      std::ranges::copy(v.bytes, out.Data());
      out.Set("shape", convert(env, v.shape));
      out.Set("channels", v.channels);
      return out;
    } else {
      return env.Null();
    }
  });
}

// A tap's newest result on its way to JS: one call at a time is queued, so a slow
// loop sees fewer results and never delays the node.
struct TapQueue {
  std::mutex mutex;
  std::optional<Value> latest;
  bool queued = false;
  Napi::FunctionReference read; // the JS thread's; empty once released

  static void push(const std::shared_ptr<TapQueue> &self, napi_env env, const Value &value) {
    {
      std::scoped_lock lock(self->mutex);
      self->latest = value;
      if (std::exchange(self->queued, true))
        return;
    }
    if (Dispatcher::tryDispatch(env, [self](Napi::Env env) { self->deliver(env); }))
      return;
    std::scoped_lock lock(self->mutex);
    self->queued = false;
  }
  void deliver(Napi::Env env) {
    std::optional<Value> value;
    {
      std::scoped_lock lock(mutex);
      queued = false;
      value.swap(latest);
    }
    if (!read.IsEmpty() && value)
      read.Call({valueOut(env, *value)});
  }
};

// tap(id, read) -> release: `read` gets the newest result of the node `id`.
FN(tap) {
  auto env = info.Env();
  try {
    const auto id = info[0].As<String>().Utf8Value();
    const auto node = Engine::instance().find(id);
    if (!node)
      throw std::invalid_argument("graph: " + id + " is no node");
    auto queue = std::make_shared<TapQueue>();
    queue->read = Persistent(info[1].As<Function>());
    queue->read.SuppressDestruct();
    auto handle = std::make_shared<std::shared_ptr<void>>(
        node->tap([queue, env = napi_env(env)](const Value &value) { TapQueue::push(queue, env, value); }));
    if (!*handle)
      throw std::invalid_argument("graph: " + id + " makes no results");
    return Function::New(env, [queue, handle](const Napi::CallbackInfo &) {
      handle->reset();
      queue->read.Reset();
    });
  }
  JS_EXCEPT(env.Undefined())
}

FN(report) {
  auto env = info.Env();
  try {
    return reportOut(env);
  }
  JS_EXCEPT(env.Undefined())
}

FN(kindsJs) {
  auto env = info.Env();
  auto out = JsObject::New(env);
  for (const auto &[name, kind] : Kind::all()) {
    auto params = Array::New(env);
    for (const auto &param : kind.params) {
      auto p = JsObject::New(env);
      p.Set("name", param.name);
      p.Set("type", param.type);
      p.Set("optional", param.optional);
      params.Set(params.Length(), p);
    }
    auto o = JsObject::New(env);
    auto ports = Array::New(env), accepts = Array::New(env);
    for (const auto &port : kind.ports) {
      ports.Set(ports.Length(), port.name);
      accepts.Set(accepts.Length(), convert(env, port.accepts));
    }
    o.Set("ports", ports);
    o.Set("accepts", accepts);
    o.Set("needs", double(kind.needs()));
    o.Set("params", params);
    o.Set("live", kind.live);
    o.Set("output", kind.output);
    o.Set("follows", kind.follows);
    if (!kind.emits.empty())
      o.Set("emits", kind.emits);
    o.Set("test", kind.test);
    out.Set(name, o);
  }
  return out;
}

} // namespace

Value fromJs(const Napi::Value &value, const std::string &what) { return valueIn(value, what); }
Napi::Value toJs(Napi::Env env, const Value &value) { return valueOut(env, value); }

void exportTo(Napi::Env env, Napi::Object &exports) {
  auto graph = JsObject::New(env);
  graph.Set("apply", Function::New<apply>(env, "apply"));
  graph.Set("check", Function::New<checkJs>(env, "check"));
  graph.Set("patch", Function::New<patch>(env, "patch"));
  graph.Set("tap", Function::New<tap>(env, "tap"));
  graph.Set("report", Function::New<report>(env, "report"));
  graph.Set("kinds", Function::New<kindsJs>(env, "kinds"));
  exports.Set("Graph", graph);
}

void shutdown(napi_env env) {
  std::vector<std::string> owners;
  {
    std::scoped_lock lock(g_envsMutex);
    for (const auto &[owner, of] : g_envs)
      if (of == env)
        owners.push_back(owner);
    std::erase_if(g_envs, [env](const auto &entry) { return entry.second == env; });
  }
  for (const auto &owner : owners)
    Engine::instance().apply(owner, {});
}

} // namespace Graph
