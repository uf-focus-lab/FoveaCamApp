// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// native-recorder: NAPI surface over the hand-rolled C++ MCAP writer
// (core/lib/Record/McapWriter). This is a TEST/CONFORMANCE surface only — the
// live recorder brick (RecorderStream) drives McapWriter directly in C++ (no
// NAPI per frame). These `__mcap*` root exports let core/test/39-mcap-writer.ts
// drive the native writer with the SAME inputs it feeds @mcap/core and compare
// the two containers byte-for-byte. Handle-based (an integer handle indexes a
// registry) to avoid a CoreObject lifetime surface for a test-only path.

#include <cstdint>
#include <map>
#include <memory>
#include <mutex>
#include <string>
#include <thread>

#include <napi.h>

#include <Aravis/ClockCalibration.h>
#include "ExposureJoin.h" // before napi-helper's macros
#include "AsyncTask.h"
#include "PortPipe.h"
#include "CoreObject.h"
#include "Record/McapWriter.h"
#include "Record/RecorderStream.h"
#include "ThreadMeter.h"
#include "napi-helper.h"

// Meter::Snapshot → JS (defined in core/lib/Aravis/ConverterStream.cpp; forward
// declared to avoid pulling the Aravis headers' global `Object` template into
// this TU's `using namespace Napi`).
namespace Arv {
Napi::Value meterSnapshotToJs(Napi::Env env, const Meter::Snapshot &s);
}

// AsyncTask<T> resolves its promise via convert(env, container, result) — the
// AsyncWorker OnOK path uses the CONTAINER form, so BOTH forms are specialized
// (a missing form links under `-undefined dynamic_lookup` and segfaults at
// call) BEFORE the AsyncTask<FinalizeResult> instantiation below.
template <>
Napi::Value convert(Napi::Env env, const Record::FinalizeResult &result) {
  static constexpr const char *outcomes[] = {"ok", "truncated", "failed"};
  auto out = Napi::Object::New(env);
  out.Set("outcome", outcomes[static_cast<int>(result.outcome)]);
  if (!result.reason.empty())
    out.Set("reason", result.reason);
  out.Set("messageCount",
          Napi::BigInt::New(env, static_cast<uint64_t>(result.stats.messageCount)));
  out.Set("chunkCount", Napi::Number::New(env, result.stats.chunkCount));
  out.Set("bytes",
          Napi::Number::New(env, static_cast<double>(result.stats.byteCount)));
  return out;
}
template <>
Napi::Value convert(Napi::Env env, const Napi::Value & /*container*/,
                    const Record::FinalizeResult &result) {
  return convert(env, result);
}

using namespace Napi;

namespace Rec {

static std::mutex g_mutex;
template <typename T> struct Owned {
  napi_env env;
  T value;
};

static auto &g_writers = *new std::map<int, Owned<std::unique_ptr<Record::McapWriter>>>();
static int g_nextHandle = 1;

static Record::McapWriter *lookup(int handle) {
  auto it = g_writers.find(handle);
  return it == g_writers.end() ? nullptr : it->second.value.get();
}

// Read a JS object as ordered key/value string pairs (object property order).
static Record::MetaMap readMetaMap(const Napi::Value &v) {
  Record::MetaMap out;
  if (!v.IsObject())
    return out;
  auto obj = v.As<Napi::Object>();
  auto names = obj.GetPropertyNames();
  for (uint32_t i = 0; i < names.Length(); ++i) {
    auto key = names.Get(i).As<Napi::String>().Utf8Value();
    out.emplace_back(key, obj.Get(key).As<Napi::String>().Utf8Value());
  }
  return out;
}

// __mcapOpen(chunkSize:number, path:string, profile:string, library:string) -> handle
Napi::Value __mcapOpen(const Napi::CallbackInfo &info) {
  auto env = info.Env();
  try {
    JS_ASSERT(info[0].IsNumber() && info[1].IsString() && info[2].IsString() &&
                  info[3].IsString(),
              TypeError, "__mcapOpen(chunkSize, path, profile, library)",
              env.Undefined());
    const uint64_t chunkSize =
        static_cast<uint64_t>(info[0].As<Napi::Number>().DoubleValue());
    const auto path = info[1].As<Napi::String>().Utf8Value();
    const auto profile = info[2].As<Napi::String>().Utf8Value();
    const auto library = info[3].As<Napi::String>().Utf8Value();
    auto writer = std::make_unique<Record::McapWriter>(chunkSize);
    writer->open(path, profile, library);
    std::scoped_lock lock(g_mutex);
    int handle = g_nextHandle++;
    g_writers.emplace(handle, Owned{static_cast<napi_env>(env), std::move(writer)});
    return Napi::Number::New(env, handle);
  }
  JS_EXCEPT(env.Undefined())
}

// __mcapRegisterSchema(handle, name, encoding, Uint8Array) -> id
Napi::Value __mcapRegisterSchema(const Napi::CallbackInfo &info) {
  auto env = info.Env();
  try {
    std::scoped_lock lock(g_mutex);
    auto *w = lookup(info[0].As<Napi::Number>().Int32Value());
    JS_ASSERT(w != nullptr, Error, "__mcapRegisterSchema: bad handle",
              env.Undefined());
    const auto name = info[1].As<Napi::String>().Utf8Value();
    const auto encoding = info[2].As<Napi::String>().Utf8Value();
    auto data = info[3].As<Napi::Uint8Array>();
    uint16_t id = w->registerSchema(name, encoding, data.Data(),
                                    data.ByteLength());
    return Napi::Number::New(env, id);
  }
  JS_EXCEPT(env.Undefined())
}

// __mcapRegisterChannel(handle, schemaId, topic, messageEncoding, metadataObj) -> id
Napi::Value __mcapRegisterChannel(const Napi::CallbackInfo &info) {
  auto env = info.Env();
  try {
    std::scoped_lock lock(g_mutex);
    auto *w = lookup(info[0].As<Napi::Number>().Int32Value());
    JS_ASSERT(w != nullptr, Error, "__mcapRegisterChannel: bad handle",
              env.Undefined());
    const uint16_t schemaId =
        static_cast<uint16_t>(info[1].As<Napi::Number>().Uint32Value());
    const auto topic = info[2].As<Napi::String>().Utf8Value();
    const auto enc = info[3].As<Napi::String>().Utf8Value();
    auto meta = readMetaMap(info[4]);
    uint16_t id = w->registerChannel(schemaId, topic, enc, meta);
    return Napi::Number::New(env, id);
  }
  JS_EXCEPT(env.Undefined())
}

// __mcapAddMessage(handle, channelId, sequence, logTime, publishTime, Uint8Array)
Napi::Value __mcapAddMessage(const Napi::CallbackInfo &info) {
  auto env = info.Env();
  try {
    std::scoped_lock lock(g_mutex);
    auto *w = lookup(info[0].As<Napi::Number>().Int32Value());
    JS_ASSERT(w != nullptr, Error, "__mcapAddMessage: bad handle",
              env.Undefined());
    const uint16_t channelId =
        static_cast<uint16_t>(info[1].As<Napi::Number>().Uint32Value());
    const uint32_t sequence = info[2].As<Napi::Number>().Uint32Value();
    const uint64_t logTime = convert<uint64_t>(info[3]);
    const uint64_t publishTime = convert<uint64_t>(info[4]);
    auto data = info[5].As<Napi::Uint8Array>();
    w->addMessage(channelId, sequence, logTime, publishTime, data.Data(),
                  data.ByteLength());
    return env.Undefined();
  }
  JS_EXCEPT(env.Undefined())
}

// __mcapAddMetadata(handle, name, metadataObj)
Napi::Value __mcapAddMetadata(const Napi::CallbackInfo &info) {
  auto env = info.Env();
  try {
    std::scoped_lock lock(g_mutex);
    auto *w = lookup(info[0].As<Napi::Number>().Int32Value());
    JS_ASSERT(w != nullptr, Error, "__mcapAddMetadata: bad handle",
              env.Undefined());
    const auto name = info[1].As<Napi::String>().Utf8Value();
    auto meta = readMetaMap(info[2]);
    w->addMetadata(name, meta);
    return env.Undefined();
  }
  JS_EXCEPT(env.Undefined())
}

// __mcapEnd(handle) -> { messageCount, chunkCount, byteCount }
Napi::Value __mcapEnd(const Napi::CallbackInfo &info) {
  auto env = info.Env();
  try {
    std::unique_ptr<Record::McapWriter> w;
    {
      std::scoped_lock lock(g_mutex);
      auto it = g_writers.find(info[0].As<Napi::Number>().Int32Value());
      JS_ASSERT(it != g_writers.end(), Error, "__mcapEnd: bad handle",
                env.Undefined());
      w = std::move(it->second.value);
      g_writers.erase(it);
    }
    auto stats = w->end();
    auto out = Napi::Object::New(env);
    out.Set("messageCount",
            Napi::BigInt::New(env, static_cast<uint64_t>(stats.messageCount)));
    out.Set("chunkCount", Napi::Number::New(env, stats.chunkCount));
    out.Set("byteCount", Napi::Number::New(env, static_cast<double>(stats.byteCount)));
    return out;
  }
  JS_EXCEPT(env.Undefined())
}

// __mcapAbort(handle) — crash-shape close (no footer/summary).
Napi::Value __mcapAbort(const Napi::CallbackInfo &info) {
  auto env = info.Env();
  try {
    std::unique_ptr<Record::McapWriter> w;
    {
      std::scoped_lock lock(g_mutex);
      auto it = g_writers.find(info[0].As<Napi::Number>().Int32Value());
      if (it != g_writers.end()) {
        w = std::move(it->second.value);
        g_writers.erase(it);
      }
    }
    if (w)
      w->abort();
    return env.Undefined();
  }
  JS_EXCEPT(env.Undefined())
}

// ============================================================================
// native-recorder Wave 2: the RECORDER BRICK surface (core.Recorder.*). The
// orchestrator's recorder-node host drives these — nothing per-frame crosses
// this boundary (frames flow producer-tap → writer thread entirely in C++).
// Handle-based registry, NAPI-thread only (the brick's own threads are
// internal). All schema/metadata constants are passed IN from JS (schema.ts
// stays the single source of truth — C++ carries no fovea constants).
// ============================================================================

static std::mutex g_recMutex;
static auto &g_recorders = *new std::map<int, Owned<std::shared_ptr<Record::RecorderStream>>>();
static int g_nextRecorder = 1;

static Record::RecorderStream *recLookup(int handle) {
  auto it = g_recorders.find(handle);
  return it == g_recorders.end() ? nullptr : it->second.value.get();
}

static std::string strField(const Napi::Object &o, const char *k) {
  return o.Get(k).As<Napi::String>().Utf8Value();
}

// create(opts) -> handle. See RecorderConfig for the field inventory.
Napi::Value recorderCreate(const Napi::CallbackInfo &info) {
  auto env = info.Env();
  try {
    JS_ASSERT(info[0].IsObject(), TypeError, "Recorder.create(opts) required",
              env.Undefined());
    auto o = info[0].As<Napi::Object>();
    Record::RecorderConfig cfg;
    cfg.id = strField(o, "id");
    cfg.filePath = strField(o, "filePath");
    cfg.chunkBytes =
        static_cast<uint64_t>(o.Get("chunkBytes").As<Napi::Number>().DoubleValue());
    cfg.maxQueued = o.Get("maxQueuedFrames").As<Napi::Number>().Uint32Value();
    cfg.profile = strField(o, "profile");
    cfg.library = strField(o, "library");
    cfg.sessionMetaName = strField(o, "sessionMetaName");
    cfg.wideCameraMetaName = strField(o, "wideCameraMetaName");
    cfg.finalizeMetaName = strField(o, "finalizeMetaName");
    cfg.session = readMetaMap(o.Get("session"));
    if (o.Has("cameraMatrix") && o.Get("cameraMatrix").IsObject()) {
      cfg.cameraMatrix = readMetaMap(o.Get("cameraMatrix"));
      cfg.hasCameraMatrix = true;
    }
    cfg.rawFrameSchemaName = strField(o, "rawFrameSchemaName");
    cfg.rawFrameSchemaData = strField(o, "rawFrameSchemaData");
    cfg.descriptorSchemaName = strField(o, "descriptorSchemaName");
    cfg.descriptorSchemaData = strField(o, "descriptorSchemaData");
    cfg.telemetrySchemaName = strField(o, "telemetrySchemaName");
    cfg.telemetrySchemaData = strField(o, "telemetrySchemaData");
    cfg.schemaEncoding = strField(o, "schemaEncoding");
    cfg.rawFrameEncoding = strField(o, "rawFrameEncoding");
    cfg.descriptorEncoding = strField(o, "descriptorEncoding");
    cfg.telemetryEncoding = strField(o, "telemetryEncoding");
    cfg.telemetryTopic = strField(o, "telemetryTopic");
    if (const auto e = o.Get("exposures"); e.IsObject()) {
      const auto eo = e.As<Napi::Object>();
      auto &exposures = cfg.exposures.emplace();
      exposures.topic = strField(eo, "topic");
      exposures.calibrationTopic = strField(eo, "calibrationTopic");
      for (int eye = 0; eye < 2; eye++)
        if (const auto name = eo.Get(eye ? "R" : "L"); name.IsString())
          exposures.streams[eye] = name.As<Napi::String>().Utf8Value();
      exposures.namedVisits = eo.Get("namedVisits").ToBoolean();
    }
    auto rec = std::make_shared<Record::RecorderStream>(std::move(cfg));
    std::scoped_lock lock(g_recMutex);
    const int handle = g_nextRecorder++;
    g_recorders.emplace(handle, Owned{static_cast<napi_env>(env), std::move(rec)});
    return Napi::Number::New(env, handle);
  }
  JS_EXCEPT(env.Undefined())
}

// addStream(handle, name, pipeId, metadataObj, wantsExtras)
Napi::Value recorderAddStream(const Napi::CallbackInfo &info) {
  auto env = info.Env();
  try {
    std::scoped_lock lock(g_recMutex);
    auto *rec = recLookup(info[0].As<Napi::Number>().Int32Value());
    JS_ASSERT(rec != nullptr, Error, "Recorder.addStream: bad handle",
              env.Undefined());
    rec->addStream(info[1].As<Napi::String>().Utf8Value(),
                   info[2].As<Napi::String>().Utf8Value(),
                   readMetaMap(info[3]),
                   info[4].ToBoolean().Value());
    return env.Undefined();
  }
  JS_EXCEPT(env.Undefined())
}

Napi::Value recorderRemoveStream(const Napi::CallbackInfo &info) {
  auto env = info.Env();
  try {
    std::scoped_lock lock(g_recMutex);
    auto *rec = recLookup(info[0].As<Napi::Number>().Int32Value());
    JS_ASSERT(rec != nullptr, Error, "Recorder.removeStream: bad handle",
              env.Undefined());
    rec->removeStream(info[1].As<Napi::String>().Utf8Value());
    return env.Undefined();
  }
  JS_EXCEPT(env.Undefined())
}

Napi::Value recorderAddDataStream(const Napi::CallbackInfo &info) {
  auto env = info.Env();
  try {
    std::scoped_lock lock(g_recMutex);
    auto *rec = recLookup(info[0].As<Napi::Number>().Int32Value());
    JS_ASSERT(rec != nullptr, Error, "Recorder.addDataStream: bad handle",
              env.Undefined());
    rec->addDataStream(info[1].As<Napi::String>().Utf8Value());
    return env.Undefined();
  }
  JS_EXCEPT(env.Undefined())
}

Napi::Value recorderRemoveDataStream(const Napi::CallbackInfo &info) {
  auto env = info.Env();
  try {
    std::scoped_lock lock(g_recMutex);
    auto *rec = recLookup(info[0].As<Napi::Number>().Int32Value());
    JS_ASSERT(rec != nullptr, Error, "Recorder.removeDataStream: bad handle",
              env.Undefined());
    rec->removeDataStream(info[1].As<Napi::String>().Utf8Value());
    return env.Undefined();
  }
  JS_EXCEPT(env.Undefined())
}

Napi::Value recorderPostData(const Napi::CallbackInfo &info) {
  auto env = info.Env();
  try {
    std::scoped_lock lock(g_recMutex);
    auto *rec = recLookup(info[0].As<Napi::Number>().Int32Value());
    JS_ASSERT(rec != nullptr, Error, "Recorder.postData: bad handle",
              env.Undefined());
    rec->postData(info[1].As<Napi::String>().Utf8Value(),
                  info[2].As<Napi::String>().Utf8Value());
    return env.Undefined();
  }
  JS_EXCEPT(env.Undefined())
}

// appendTelemetry(handle, seq, logTimeNs (bigint), payloadJson)
Napi::Value recorderAppendTelemetry(const Napi::CallbackInfo &info) {
  auto env = info.Env();
  try {
    std::scoped_lock lock(g_recMutex);
    auto *rec = recLookup(info[0].As<Napi::Number>().Int32Value());
    JS_ASSERT(rec != nullptr, Error, "Recorder.appendTelemetry: bad handle",
              env.Undefined());
    bool lossless = false;
    const int64_t logTimeNs =
        info[2].IsBigInt() ? info[2].As<Napi::BigInt>().Int64Value(&lossless)
                           : static_cast<int64_t>(
                                 info[2].As<Napi::Number>().DoubleValue());
    rec->appendTelemetry(info[1].As<Napi::Number>().Uint32Value(), logTimeNs,
                         info[3].As<Napi::String>().Utf8Value());
    return env.Undefined();
  }
  JS_EXCEPT(env.Undefined())
}

// exposuresIn(handle) -> the IN port of the motion stream's records
Napi::Value recorderExposuresIn(const Napi::CallbackInfo &info) {
  auto env = info.Env();
  try {
    std::scoped_lock lock(g_recMutex);
    auto *rec = recLookup(info[0].As<Napi::Number>().Int32Value());
    JS_ASSERT(rec != nullptr, Error, "Recorder.exposuresIn: bad handle", env.Undefined());
    return PortPipe::createInPortJs(env, rec->exposuresIn());
  }
  JS_EXCEPT(env.Undefined())
}

Napi::Value recorderNameVisit(const Napi::CallbackInfo &info) {
  auto env = info.Env();
  try {
    std::scoped_lock lock(g_recMutex);
    if (auto *rec = recLookup(info[0].As<Napi::Number>().Int32Value()))
      rec->nameVisit(info[1].As<Napi::Number>().Uint32Value(), info[2].As<Napi::String>().Utf8Value());
    return env.Undefined();
  }
  JS_EXCEPT(env.Undefined())
}

Napi::Value recorderSetCalibration(const Napi::CallbackInfo &info) {
  auto env = info.Env();
  try {
    std::scoped_lock lock(g_recMutex);
    if (auto *rec = recLookup(info[0].As<Napi::Number>().Int32Value()))
      rec->setCalibration(info[1].As<Napi::String>().Utf8Value(), info[2].As<Napi::String>().Utf8Value());
    return env.Undefined();
  }
  JS_EXCEPT(env.Undefined())
}

Napi::Value recorderFinishExposures(const Napi::CallbackInfo &info) {
  auto env = info.Env();
  try {
    std::scoped_lock lock(g_recMutex);
    if (auto *rec = recLookup(info[0].As<Napi::Number>().Int32Value()))
      rec->finishExposures();
    return env.Undefined();
  }
  JS_EXCEPT(env.Undefined())
}

Napi::Value textsOut(Napi::Env env, const std::vector<std::string> &texts) {
  auto out = Napi::Array::New(env, texts.size());
  for (uint32_t i = 0; i < texts.size(); i++)
    out.Set(i, Napi::String::New(env, texts[i]));
  return out;
}

Napi::Value recorderTakeExposureNotes(const Napi::CallbackInfo &info) {
  auto env = info.Env();
  try {
    std::scoped_lock lock(g_recMutex);
    auto *rec = recLookup(info[0].As<Napi::Number>().Int32Value());
    return textsOut(env, rec ? rec->takeExposureNotes() : std::vector<std::string>{});
  }
  JS_EXCEPT(env.Undefined())
}

// __testExposureJoin() -> { port, records(), join(joinsL, joinsR, named) }:
// keeps the records a motion stream sends to `port`; a join takes them by index.
Napi::Value testExposureJoin(const Napi::CallbackInfo &info) {
  using Call = const Napi::CallbackInfo &;
  auto env = info.Env();
  try {
    struct Records {
      std::mutex mutex;
      std::vector<Motion::ExposureRecordPtr> list;
    };
    struct Bench {
      std::vector<std::string> posts, notes;
      std::unique_ptr<Record::ExposureJoin> join;
    };
    static const auto nanoseconds = [](const Napi::Value &v) {
      bool lossless = false;
      return v.As<Napi::BigInt>().Int64Value(&lossless);
    };
    auto records = std::make_shared<Records>();
    auto o = Napi::Object::New(env);
    o.Set("port", PortPipe::createInPortJs(env, PortPipe::makeInPort<Motion::ExposureRecordPtr>(
                                                    "bench", "exposures", Motion::RECORD_TAG,
                                                    [records](const Motion::ExposureRecordPtr &record) {
                                                      std::scoped_lock lock(records->mutex);
                                                      records->list.push_back(record);
                                                    })));
    o.Set("records", Function::New(env, [records](Call call) -> Napi::Value {
      std::scoped_lock lock(records->mutex);
      return Napi::Number::New(call.Env(), double(records->list.size()));
    }));
    o.Set("join", Function::New(env, [records](Call call) -> Napi::Value {
      auto env = call.Env();
      auto bench = std::make_shared<Bench>();
      auto *b = bench.get();
      b->join = std::make_unique<Record::ExposureJoin>(
          std::array{call[0].ToBoolean().Value(), call[1].ToBoolean().Value()}, call[2].ToBoolean().Value(),
          Record::ExposureJoin::Out{
              .post = [b](std::string json) { b->posts.push_back(std::move(json)); },
              .calibration = [b](const std::string &id) { b->notes.push_back("calibration " + id); },
              .slip = [b](std::string detail) { b->notes.push_back(std::move(detail)); },
          });
      auto o = Napi::Object::New(env);
      o.Set("nameVisit", Function::New(env, [bench](Call call) {
        bench->join->nameVisit(call[0].As<Napi::Number>().Uint32Value(), call[1].As<Napi::String>().Utf8Value());
      }));
      o.Set("record", Function::New(env, [bench, records](Call call) {
        std::scoped_lock lock(records->mutex);
        bench->join->addExposure(records->list.at(call[0].As<Napi::Number>().Uint32Value()), nanoseconds(call[1]));
      }));
      o.Set("frame", Function::New(env, [bench](Call call) {
        bench->join->addFrame(call[0].As<Napi::Number>().Int32Value(),
                              {call[1].As<Napi::Number>().Uint32Value(), nanoseconds(call[2]), nanoseconds(call[3])},
                              nanoseconds(call[4]));
      }));
      o.Set("flush", Function::New(env, [bench](Call call) {
        bench->join->flush(nanoseconds(call[0]), call[1].ToBoolean());
      }));
      o.Set("take", Function::New(env, [bench](Call call) -> Napi::Value {
        auto out = Napi::Object::New(call.Env());
        out.Set("posts", textsOut(call.Env(), std::exchange(bench->posts, {})));
        out.Set("notes", textsOut(call.Env(), std::exchange(bench->notes, {})));
        return out;
      }));
      return o;
    }));
    return o;
  }
  JS_EXCEPT(env.Undefined())
}

Napi::Value testJsonNumber(const Napi::CallbackInfo &info) {
  return Napi::String::New(info.Env(), Record::jsonNumber(info[0].As<Napi::Number>().DoubleValue()));
}

// takeNotices(handle) -> [{stream, seq, logTimeNs, tNs}] (extras dispatch,
// drained on the host's low-rate poll — out-of-loop, never per-frame JS).
Napi::Value recorderTakeNotices(const Napi::CallbackInfo &info) {
  auto env = info.Env();
  try {
    std::scoped_lock lock(g_recMutex);
    auto *rec = recLookup(info[0].As<Napi::Number>().Int32Value());
    JS_ASSERT(rec != nullptr, Error, "Recorder.takeNotices: bad handle",
              env.Undefined());
    auto notices = rec->takeNotices();
    auto arr = Napi::Array::New(env, notices.size());
    for (size_t i = 0; i < notices.size(); ++i) {
      auto row = Napi::Object::New(env);
      row.Set("stream", Napi::String::New(env, notices[i].stream));
      row.Set("seq", Napi::Number::New(env, notices[i].seq));
      row.Set("logTimeNs",
              Napi::BigInt::New(env, static_cast<int64_t>(notices[i].logTimeNs)));
      row.Set("tNs", Napi::BigInt::New(env, static_cast<int64_t>(notices[i].tNs)));
      arr.Set(static_cast<uint32_t>(i), row);
    }
    return arr;
  }
  JS_EXCEPT(env.Undefined())
}

// stats(handle) -> { [stream]: {ingested,dropped,droppedQueue,droppedRing,
// written,bytes} } — the recorder-node.ts StreamCounters shape, verbatim.
Napi::Value recorderStats(const Napi::CallbackInfo &info) {
  auto env = info.Env();
  try {
    std::scoped_lock lock(g_recMutex);
    auto *rec = recLookup(info[0].As<Napi::Number>().Int32Value());
    JS_ASSERT(rec != nullptr, Error, "Recorder.stats: bad handle",
              env.Undefined());
    auto stats = rec->stats();
    auto out = Napi::Object::New(env);
    for (const auto &[name, c] : stats) {
      auto row = Napi::Object::New(env);
      row.Set("ingested", Napi::Number::New(env, static_cast<double>(c.ingested)));
      row.Set("dropped", Napi::Number::New(env, static_cast<double>(c.dropped)));
      row.Set("droppedQueue",
              Napi::Number::New(env, static_cast<double>(c.droppedQueue)));
      row.Set("droppedRing",
              Napi::Number::New(env, static_cast<double>(c.droppedRing)));
      row.Set("droppedUpstream",
              Napi::Number::New(env, static_cast<double>(c.droppedUpstream)));
      row.Set("written", Napi::Number::New(env, static_cast<double>(c.written)));
      row.Set("bytes", Napi::Number::New(env, static_cast<double>(c.bytes)));
      out.Set(name, row);
    }
    return out;
  }
  JS_EXCEPT(env.Undefined())
}

// probe(handle) -> the writer thread's profiling metric block.
Napi::Value recorderProbe(const Napi::CallbackInfo &info) {
  auto env = info.Env();
  try {
    std::scoped_lock lock(g_recMutex);
    auto *rec = recLookup(info[0].As<Napi::Number>().Int32Value());
    JS_ASSERT(rec != nullptr, Error, "Recorder.probe: bad handle",
              env.Undefined());
    return Arv::meterSnapshotToJs(env, rec->probe());
  }
  JS_EXCEPT(env.Undefined())
}

// finalize(handle, durationSec, exposureRecordsDropped = 0) -> Promise<{outcome, reason?, messageCount,
// chunkCount, bytes}>. Phase 1 (tap detach + drain marker) runs HERE on the
// NAPI thread; the AsyncTask thread only waits for the writer's completion
// signal and shares ownership, so destroy() may run while it waits.
Napi::Value recorderFinalize(const Napi::CallbackInfo &info) {
  auto env = info.Env();
  try {
    std::shared_ptr<Record::RecorderStream> rec;
    {
      std::scoped_lock lock(g_recMutex);
      auto it = g_recorders.find(info[0].As<Napi::Number>().Int32Value());
      if (it != g_recorders.end())
        rec = it->second.value;
    }
    JS_ASSERT(rec != nullptr, Error, "Recorder.finalize: bad handle",
              env.Undefined());
    const double durationSec = info[1].As<Napi::Number>().DoubleValue();
    rec->beginFinalize(durationSec, info[2].IsNumber() ? uint64_t(info[2].As<Napi::Number>().Int64Value()) : 0);
    return AsyncTask<Record::FinalizeResult>::run(
        env, [rec] { return rec->waitFinalize(); }, "Recorder.finalize");
  }
  JS_EXCEPT(env.Undefined())
}

// failure(handle) -> the write failure that stopped the recording, or null.
Napi::Value recorderFailure(const Napi::CallbackInfo &info) {
  auto env = info.Env();
  try {
    std::scoped_lock lock(g_recMutex);
    auto *rec = recLookup(info[0].As<Napi::Number>().Int32Value());
    JS_ASSERT(rec != nullptr, Error, "Recorder.failure: bad handle",
              env.Undefined());
    auto reason = rec->failure();
    return reason ? Napi::Value(Napi::String::New(env, *reason)) : env.Null();
  }
  JS_EXCEPT(env.Undefined())
}

// abort(handle) — crash-shape stop; unblocks a pending finalize (truncated).
Napi::Value recorderAbort(const Napi::CallbackInfo &info) {
  auto env = info.Env();
  try {
    std::scoped_lock lock(g_recMutex);
    auto *rec = recLookup(info[0].As<Napi::Number>().Int32Value());
    if (rec)
      rec->abort();
    return env.Undefined();
  }
  JS_EXCEPT(env.Undefined())
}

// destroy(handle) — abort if still running and free. A writer that has not
// exited (wedged in a write) is joined on a detached thread, never here.
Napi::Value recorderDestroy(const Napi::CallbackInfo &info) {
  auto env = info.Env();
  try {
    std::shared_ptr<Record::RecorderStream> rec;
    {
      std::scoped_lock lock(g_recMutex);
      auto it = g_recorders.find(info[0].As<Napi::Number>().Int32Value());
      if (it != g_recorders.end()) {
        rec = std::move(it->second.value);
        g_recorders.erase(it);
      }
    }
    if (!rec)
      return env.Undefined();
    rec->abort();
    if (!rec->writerDone())
      std::thread([rec = std::move(rec)]() mutable { rec.reset(); }).detach();
    return env.Undefined();
  }
  JS_EXCEPT(env.Undefined())
}

// Registers the `core.Recorder` namespace onto the root exports.
void shutdown(napi_env env) {
  std::vector<std::shared_ptr<Record::RecorderStream>> recorders;
  {
    std::scoped_lock lock(g_recMutex);
    for (auto it = g_recorders.begin(); it != g_recorders.end();) {
      if (it->second.env == env) {
        recorders.push_back(std::move(it->second.value));
        it = g_recorders.erase(it);
      } else {
        ++it;
      }
    }
  }
  for (auto &rec : recorders) {
    rec->abort(); // synchronously remove publisher taps
    if (!rec->writerDone())
      std::thread([pending = std::move(rec)]() mutable { pending.reset(); }).detach();
  }
  std::scoped_lock lock(g_mutex);
  std::erase_if(g_writers, [env](const auto &entry) {
    return entry.second.env == env;
  });
}

void exportRecorderNamespace(Napi::Env env, Napi::Object &exports) {
  auto ns = Napi::Object::New(env);
  ns.Set("create", Function::New<recorderCreate>(env, "create"));
  ns.Set("addStream", Function::New<recorderAddStream>(env, "addStream"));
  ns.Set("removeStream",
         Function::New<recorderRemoveStream>(env, "removeStream"));
  ns.Set("addDataStream",
         Function::New<recorderAddDataStream>(env, "addDataStream"));
  ns.Set("removeDataStream",
         Function::New<recorderRemoveDataStream>(env, "removeDataStream"));
  ns.Set("postData", Function::New<recorderPostData>(env, "postData"));
  ns.Set("appendTelemetry",
         Function::New<recorderAppendTelemetry>(env, "appendTelemetry"));
  ns.Set("exposuresIn", Function::New<recorderExposuresIn>(env, "exposuresIn"));
  ns.Set("nameVisit", Function::New<recorderNameVisit>(env, "nameVisit"));
  ns.Set("setCalibration", Function::New<recorderSetCalibration>(env, "setCalibration"));
  ns.Set("finishExposures", Function::New<recorderFinishExposures>(env, "finishExposures"));
  ns.Set("takeExposureNotes", Function::New<recorderTakeExposureNotes>(env, "takeExposureNotes"));
  ns.Set("__testExposureJoin", Function::New<testExposureJoin>(env, "__testExposureJoin"));
  ns.Set("__testJsonNumber", Function::New<testJsonNumber>(env, "__testJsonNumber"));
  ns.Set("takeNotices", Function::New<recorderTakeNotices>(env, "takeNotices"));
  ns.Set("stats", Function::New<recorderStats>(env, "stats"));
  ns.Set("probe", Function::New<recorderProbe>(env, "probe"));
  ns.Set("finalize", Function::New<recorderFinalize>(env, "finalize"));
  ns.Set("abort", Function::New<recorderAbort>(env, "abort"));
  ns.Set("failure", Function::New<recorderFailure>(env, "failure"));
  ns.Set("destroy", Function::New<recorderDestroy>(env, "destroy"));
  exports.Set("Recorder", ns);
}

} // namespace Rec
