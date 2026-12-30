// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The `core.Pipe` namespace over the pipe hub (lib/Graph/Pipe.cpp).

#include <GraphModule.h>
#include <Pipe.h>
#include <PipeModule.h>

#include <optional>
#include <stdexcept>

namespace Pipe {
namespace {

using namespace Napi;

uint32_t u32(const Object &o, const char *k, uint32_t fallback = 0) {
  if (!o.Has(k) || o.Get(k).IsUndefined() || o.Get(k).IsNull())
    return fallback;
  return static_cast<uint32_t>(o.Get(k).As<Number>().Uint32Value());
}

std::string str(const Object &o, const char *k) {
  if (!o.Has(k) || o.Get(k).IsUndefined() || o.Get(k).IsNull())
    return {};
  return o.Get(k).As<String>().Utf8Value();
}

PipeSpec specFromValue(const Value &value) {
  const auto o = value.As<Object>();
  PipeSpec spec;
  spec.id = str(o, "id");
  spec.pixelFormat = str(o, "pixelFormat");
  spec.dtype = str(o, "dtype");
  spec.width = u32(o, "width");
  spec.height = u32(o, "height");
  spec.channels = u32(o, "channels", 1);
  spec.stride = u32(o, "stride");
  spec.bytesPerFrame =
      o.Has("bytesPerFrame")
          ? o.Get("bytesPerFrame").As<Number>().Int64Value()
          : 0;
  spec.ringDepth = u32(o, "ringDepth", ShmRing::SLOT_COUNT);
  spec.maxWidth = u32(o, "maxWidth");
  spec.maxHeight = u32(o, "maxHeight");
  spec.maxBytes =
      o.Has("maxBytes") ? o.Get("maxBytes").As<Number>().Int64Value() : 0;
  if (spec.id.empty())
    throw std::runtime_error("PipeSpec.id required");
  return spec;
}

Object specToObject(Env env, const PipeSpec &s) {
  auto o = Object::New(env);
  o.Set("id", String::New(env, s.id));
  o.Set("pixelFormat", String::New(env, s.pixelFormat));
  o.Set("dtype", String::New(env, s.dtype));
  o.Set("width", Number::New(env, s.width));
  o.Set("height", Number::New(env, s.height));
  o.Set("channels", Number::New(env, s.channels));
  o.Set("stride", Number::New(env, s.stride));
  o.Set("bytesPerFrame", Number::New(env, static_cast<double>(s.bytesPerFrame)));
  o.Set("ringDepth", Number::New(env, s.ringDepth));
  o.Set("maxWidth", Number::New(env, s.maxWidth));
  o.Set("maxHeight", Number::New(env, s.maxHeight));
  o.Set("maxBytes", Number::New(env, static_cast<double>(s.maxBytes)));
  return o;
}

Value advertise(const CallbackInfo &info) {
  auto env = info.Env();
  try {
    return Number::New(env,
                       PipeHub::instance().advertise(env, specFromValue(info[0])));
  } catch (const std::exception &e) {
    Error::New(env, e.what()).ThrowAsJavaScriptException();
    return env.Undefined();
  }
}

// The rate argument of connect/disconnect: absent = every frame, 0 = no ring.
double rateArgument(const Value &value) {
  if (value.IsUndefined())
    return Demand::EVERY_FRAME;
  const double hz = value.IsNumber() ? value.As<Number>().DoubleValue() : -1;
  if (!(hz >= 0))
    throw std::invalid_argument("maxHz must be a number of at least 0");
  return hz;
}

Value connect(const CallbackInfo &info) {
  auto env = info.Env();
  try {
    const auto id = info[0].As<String>().Utf8Value();
    const auto pub = PipeHub::instance().publisher(id);
    pub->connect(rateArgument(info[1]));
    auto handle = Object::New(env);
    handle.Set("pipeId", String::New(env, id));
    handle.Set("shmName", String::New(env, pub->shmName()));
    handle.Set("spec", specToObject(env, pub->spec()));
    handle.Set("ringDepth", Number::New(env, pub->spec().ringDepth));
    handle.Set("epoch", Number::New(env, pub->epoch())); // reuse-safe identity
    auto layout = Object::New(env);
    layout.Set("layoutVersion", Number::New(env, ShmRing::LAYOUT_VERSION));
    layout.Set("magic", String::New(env, std::string(ShmRing::MAGIC, 7)));
    handle.Set("headerLayout", layout);
    return handle;
  } catch (const std::exception &e) {
    Error::New(env, e.what()).ThrowAsJavaScriptException();
    return env.Undefined();
  }
}

Value disconnect(const CallbackInfo &info) {
  auto env = info.Env();
  try {
    const auto id = info[0].As<String>().Utf8Value();
    std::optional<uint32_t> epoch;
    if (info[1].IsNumber())
      epoch = info[1].As<Number>().Uint32Value();
    return Number::New(env, PipeHub::instance().disconnect(id, epoch, rateArgument(info[2])));
  } catch (const std::exception &e) {
    Error::New(env, e.what()).ThrowAsJavaScriptException();
    return env.Undefined();
  }
}

Value consumers(const CallbackInfo &info) {
  auto env = info.Env();
  try {
    const auto id = info[0].As<String>().Utf8Value();
    return Number::New(env, PipeHub::instance().publisher(id)->consumers());
  } catch (const std::exception &e) {
    Error::New(env, e.what()).ThrowAsJavaScriptException();
    return env.Undefined();
  }
}

Value close(const CallbackInfo &info) {
  auto env = info.Env();
  try {
    PipeHub::instance().publisher(info[0].As<String>().Utf8Value())->close();
  } catch (const std::exception &e) {
    Error::New(env, e.what()).ThrowAsJavaScriptException();
  }
  return env.Undefined();
}

Value attachSynthetic(const CallbackInfo &info) {
  auto env = info.Env();
  try {
    const auto id = info[0].As<String>().Utf8Value();
    const double fps =
        info[1].IsNumber() ? info[1].As<Number>().DoubleValue() : 60.0;
    const uint8_t seed = info[2].IsNumber()
                             ? static_cast<uint8_t>(info[2].As<Number>().Uint32Value())
                             : 0;
    PipeHub::instance().attachSynthetic(id, fps, seed);
  } catch (const std::exception &e) {
    Error::New(env, e.what()).ThrowAsJavaScriptException();
  }
  return env.Undefined();
}

Value drop(const CallbackInfo &info) {
  auto env = info.Env();
  try {
    PipeHub::instance().drop(info[0].As<String>().Utf8Value());
  } catch (const std::exception &e) {
    Error::New(env, e.what()).ThrowAsJavaScriptException();
  }
  return env.Undefined();
}

// Out-of-loop probe of a pipe's native producer meter → WorkloadSnapshot shape.
Value probe(const CallbackInfo &info) {
  auto env = info.Env();
  try {
    const auto id = info[0].As<String>().Utf8Value();
    return Arv::meterSnapshotToJs(env, PipeHub::instance().publisher(id)->probe());
  } catch (const std::exception &e) {
    Error::New(env, e.what()).ThrowAsJavaScriptException();
    return env.Undefined();
  }
}

Value injectStall(const CallbackInfo &info) {
  auto env = info.Env();
  try {
    const auto id = info[0].As<String>().Utf8Value();
    const double ms = info[1].IsNumber() ? info[1].As<Number>().DoubleValue() : 0;
    PipeHub::instance().injectStall(id, ms);
  } catch (const std::exception &e) {
    Error::New(env, e.what()).ThrowAsJavaScriptException();
  }
  return env.Undefined();
}

// Test hook (C-20): offer one synthetic frame of ACTIVE size w×h (filled with
// `byte`) into a live pipe, on the calling thread — drives the resize/reuse
// tests without the synthetic producer thread. v5 (ring-v5-payload-bytes): an
// optional 5th arg `payloadBytes` publishes an OPAQUE variable-length blob — the
// buffer is filled with a RAMP `(byte + i) & 0xff` (verifiable content), offered
// with `FrameInfo.payloadBytes` set so the ring records the exact length while
// width/height keep the source identity.
Value offerFrame(const CallbackInfo &info) {
  auto env = info.Env();
  try {
    const auto id = info[0].As<String>().Utf8Value();
    const uint32_t w = info[1].As<Number>().Uint32Value();
    const uint32_t h = info[2].As<Number>().Uint32Value();
    const uint8_t byte =
        info[3].IsNumber() ? static_cast<uint8_t>(info[3].As<Number>().Uint32Value())
                           : 0;
    const auto pub = PipeHub::instance().publisher(id);
    const uint32_t channels = pub->spec().channels;
    const size_t dimsBytes = static_cast<size_t>(w) * h * channels;
    const size_t payloadBytes =
        info[4].IsNumber()
            ? static_cast<size_t>(info[4].As<Number>().Int64Value())
            : 0;
    FrameInfo fi{w, h, channels, w * channels, dimsBytes};
    ShmRing::FrameMeta meta;
    if (payloadBytes > 0) {
      std::vector<uint8_t> buf(payloadBytes);
      for (size_t i = 0; i < payloadBytes; ++i)
        buf[i] = static_cast<uint8_t>((byte + i) & 0xff);
      fi.payloadBytes = payloadBytes;
      pub->offer(buf.data(), fi, meta);
    } else {
      std::vector<uint8_t> buf(dimsBytes, byte);
      pub->offer(buf.data(), fi, meta);
    }
  } catch (const std::exception &e) {
    Error::New(env, e.what()).ThrowAsJavaScriptException();
  }
  return env.Undefined();
}

// Test hooks (C-21): install a consumer gate that records each fire, and read
// the recorded log — proves the gate fires immediately-on-register (current
// state) + on 0↔1 edges only.
std::map<std::string, std::vector<bool>> g_testGateLog;

Value installTestGate(const CallbackInfo &info) {
  auto env = info.Env();
  try {
    const auto id = info[0].As<String>().Utf8Value();
    g_testGateLog[id].clear();
    PipeHub::instance().setConsumerGate(id, [id](bool active) {
      g_testGateLog[id].push_back(active);
    });
  } catch (const std::exception &e) {
    Error::New(env, e.what()).ThrowAsJavaScriptException();
  }
  return env.Undefined();
}

Value testGateLog(const CallbackInfo &info) {
  auto env = info.Env();
  const auto id = info[0].As<String>().Utf8Value();
  const auto &log = g_testGateLog[id];
  auto arr = Array::New(env, log.size());
  for (size_t i = 0; i < log.size(); ++i)
    arr.Set(static_cast<uint32_t>(i), Boolean::New(env, log[i]));
  return arr;
}

// Enumerate every ADVERTISED pipe without connecting (C-24 item 2): identity +
// spec + epoch + consumer refcount + closed + exact bytesTotal — the graph
// topology's discovery + per-edge byte-flow source.
Value list(const CallbackInfo &info) {
  auto env = info.Env();
  try {
    auto entries = PipeHub::instance().list();
    auto arr = Array::New(env, entries.size());
    uint32_t i = 0;
    for (const auto &pipe : entries) {
      auto o = Object::New(env);
      o.Set("id", String::New(env, pipe->spec().id));
      o.Set("spec", specToObject(env, pipe->spec()));
      o.Set("epoch", Number::New(env, pipe->epoch()));
      o.Set("consumers", Number::New(env, pipe->consumers()));
      o.Set("closed", Boolean::New(env, pipe->isClosed()));
      o.Set("bytesTotal", Number::New(env, static_cast<double>(pipe->bytesTotal())));
      arr.Set(i++, o);
    }
    return arr;
  } catch (const std::exception &e) {
    Error::New(env, e.what()).ThrowAsJavaScriptException();
    return env.Undefined();
  }
}

} // namespace

void exportPipeNamespace(Napi::Env env, Napi::Object &exports) {
  exports.Set("advertise", Function::New(env, advertise, "advertise"));
  exports.Set("connect", Function::New(env, connect, "connect"));
  exports.Set("disconnect", Function::New(env, disconnect, "disconnect"));
  exports.Set("consumers", Function::New(env, consumers, "consumers"));
  exports.Set("close", Function::New(env, close, "close"));
  exports.Set("attachSynthetic",
              Function::New(env, attachSynthetic, "attachSynthetic"));
  exports.Set("injectStall", Function::New(env, injectStall, "injectStall"));
  exports.Set("probe", Function::New(env, probe, "probe"));
  exports.Set("list", Function::New(env, list, "list"));
  exports.Set("offerFrame", Function::New(env, offerFrame, "offerFrame"));
  exports.Set("installTestGate",
              Function::New(env, installTestGate, "installTestGate"));
  exports.Set("testGateLog", Function::New(env, testGateLog, "testGateLog"));
  exports.Set("drop", Function::New(env, drop, "drop"));
}

} // namespace Pipe
