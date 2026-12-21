// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, zhangyuxuan@ufl.edu
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include <array>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <functional>
#include <mutex>
#include <stdexcept>
#include <thread>
#include <vector>

#include <napi.h>
#ifndef _WIN32
#include <fcntl.h>
#include <termios.h>
#include <unistd.h>
#endif
#if defined(__APPLE__)
#include <util.h>
#elif !defined(_WIN32)
#include <pty.h>
#endif

#include <Protocol/Version.h>
#include <convert.h>

#include "Cleanup.h"
#include "ControllerLink.h"
#include "Dispatcher.h"
#include "Serial.h"
#include "napi-helper.h"
#include "utils/debug.h"

using namespace Napi;
using Controller::Failure;
using Controller::Response;
using Protocol::Method;
using Protocol::Property;

namespace {

template <size_t N>
const char *nameOf(const std::array<const char *, N> &names, unsigned value) {
  return value < N ? names[value] : "unknown";
}

constexpr std::array<const char *, 6> DISARM = {
    "none", "host", "lease", "crash", "watchdog", "fault"};
constexpr std::array<const char *, 2> PROFILE = {"baseline", "lifted"};
constexpr std::array<const char *, 8> GRANT = {
    "granted",      "notRequested", "noMirrorRecord", "noBind",
    "bindMismatch", "storeIgnored", "unsupported",    "mirrorModel"};
constexpr std::array<const char *, 19> STATUS = {
    "Ok",       "Malformed", "Unknown",   "Disabled",     "Busy",
    "Range",    "Late",      "Full",      "Timeout",      "Stale",
    "Slew",     "Acceleration", "Join",   "Gap",          "Cancelled",
    "Throttled", "SafeMode", "Storage",   "Overlap"};
constexpr std::array<const char *, Packet::FAULT_KINDS> FAULT = {
    "unknown",  "underrun", "lateSplice",  "guardClamped", "lateTick",
    "unknown",  "storeRecord", "txDropped", "logDropped"};
constexpr std::array<const char *, 7> STORE_OP = {
    "list", "read", "write", "commit", "delete", "format", "reload"};
constexpr std::array<const char *, 4> RECORD_STATUS = {
    "ok", "badCrc", "unknownSchema", "badLength"};
constexpr std::array<const char *, 3> BIND_RESULT = {"match", "mismatch",
                                                      "absent"};
constexpr std::array<const char *, 6> RECORD_KIND = {
    "none", "mirror", "steering", "camera", "rig", "binding"};
constexpr std::array<const char *, 4> SUBJECT = {"L", "R", "C", "rig"};

template <size_t N>
unsigned indexOf(const std::array<const char *, N> &names,
                 const std::string &name, const char *what) {
  for (unsigned i = 0; i < N; i++)
    if (name == names[i])
      return i;
  throw std::invalid_argument(std::string("Unknown ") + what + ": " + name);
}

Napi::Value big(Napi::Env env, uint64_t value) {
  return BigInt::New(env, value);
}

Napi::Value nameOrNumber(Napi::Env env, const char *name, unsigned value) {
  if (std::strcmp(name, "unknown") == 0)
    return Number::New(env, value);
  return String::New(env, name);
}

Napi::Array cameras(Napi::Env env, uint8_t mask) {
  auto out = Array::New(env);
  uint32_t i = 0;
  if (mask & Packet::CAM_C)
    out.Set(i++, String::New(env, "C"));
  if (mask & Packet::CAM_L)
    out.Set(i++, String::New(env, "L"));
  if (mask & Packet::CAM_R)
    out.Set(i++, String::New(env, "R"));
  return out;
}

Napi::Object point(Napi::Env env, int16_t x, int16_t y) {
  auto out = Object::New(env);
  out.Set("x", Number::New(env, x));
  out.Set("y", Number::New(env, y));
  return out;
}

std::string hex(const uint8_t *bytes, size_t size) {
  static constexpr char digits[] = "0123456789abcdef";
  std::string out;
  for (size_t i = 0; i < size; i++) {
    out.push_back(digits[bytes[i] >> 4]);
    out.push_back(digits[bytes[i] & 15]);
  }
  return out;
}

template <typename T> T payloadAs(const Response &response, const char *what) {
  T out;
  if (response.payload.size() != sizeof(T))
    throw std::runtime_error(
        std::string("Malformed ") + what + " reply: " +
        std::to_string(response.payload.size()) + " bytes, expected " +
        std::to_string(sizeof(T)));
  std::memcpy(&out, response.payload.data(), sizeof(T));
  return out;
}

template <typename T> T prefixAs(const Response &response, const char *what) {
  T out;
  if (response.payload.size() < sizeof(T))
    throw std::runtime_error(std::string("Malformed ") + what + " reply");
  std::memcpy(&out, response.payload.data(), sizeof(T));
  return out;
}

// ---- decoders ---------------------------------------------------------------

Napi::Object decodeVersion(Napi::Env env, const Packet::Version &v) {
  auto out = Object::New(env);
  out.Set("major", Number::New(env, v.major));
  out.Set("minor", Number::New(env, v.minor));
  out.Set("patch", Number::New(env, v.patch));
  return out;
}

Napi::Object decodeState(Napi::Env env, const Packet::State &s) {
  auto out = Object::New(env);
  out.Set("enabled", Boolean::New(env, s.enabled != 0));
  out.Set("disarm", String::New(env, nameOf(DISARM, s.disarm)));
  out.Set("safeMode", Boolean::New(env, s.safe_mode != 0));
  out.Set("storeIgnored", Boolean::New(env, s.store_ignored != 0));
  out.Set("watchdogResets", Number::New(env, s.watchdog_resets));
  out.Set("bias", Number::New(env, s.bias));
  out.Set("now", big(env, s.now));
  out.Set("profile", String::New(env, nameOf(PROFILE, s.profile)));
  out.Set("grant", String::New(env, nameOf(GRANT, s.grant)));
  auto lanes = Array::New(env, Packet::LANES);
  for (uint32_t i = 0; i < Packet::LANES; i++) {
    const Packet::LaneStatus lane = s.lanes[i];
    auto o = Object::New(env);
    o.Set("playingSeq", Number::New(env, lane.playing_seq));
    o.Set("tailSeq", Number::New(env, lane.tail_seq));
    o.Set("free", Number::New(env, lane.free));
    o.Set("x", Number::New(env, lane.x));
    o.Set("y", Number::New(env, lane.y));
    o.Set("moving", Boolean::New(env, lane.flags & Packet::LANE_MOVING));
    o.Set("braking", Boolean::New(env, lane.flags & Packet::LANE_BRAKING));
    lanes.Set(i, o);
  }
  out.Set("lanes", lanes);
  out.Set("triggersFree", Number::New(env, s.triggers_free));
  out.Set("maxLoopGapUs", Number::New(env, s.max_loop_gap_us));
  out.Set("tickJitterUs", Number::New(env, s.tick_jitter_us));
  out.Set("maxLateWriteUs", Number::New(env, s.max_late_write_us));
  out.Set("txDropped", Number::New(env, s.tx_dropped));
  out.Set("storeRevision", Number::New(env, s.store_revision));
  out.Set("manifestDigest", Number::New(env, s.manifest_digest));
  auto peaks = Array::New(env, Packet::LANES);
  for (uint32_t i = 0; i < Packet::LANES; i++)
    peaks.Set(i, Number::New(env, s.envelope_peak[i] / 1000.0));
  out.Set("envelopePeak", peaks);
  out.Set("maxTickBusyUs", Number::New(env, s.max_tick_busy_us));
  out.Set("maxTickPlaybackUs", Number::New(env, s.max_tick_playback_us));
  out.Set("maxTriggerBusyUs", Number::New(env, s.max_trigger_busy_us));
  out.Set("filterHz", Number::New(env, s.filter_hz));
  return out;
}

Napi::Object decodeEnableReply(Napi::Env env, const Packet::EnableReply &r) {
  auto out = Object::New(env);
  out.Set("enabled", Boolean::New(env, r.enabled != 0));
  out.Set("profile", String::New(env, nameOf(PROFILE, r.profile)));
  out.Set("grant", String::New(env, nameOf(GRANT, r.grant)));
  return out;
}

Napi::Object decodeEye(Napi::Env env, const Packet::EyeStrobe &e) {
  auto out = Object::New(env);
  out.Set("strobeRise", big(env, e.strobe_rise));
  out.Set("strobeFall", big(env, e.strobe_fall));
  out.Set("seqAtRise", Number::New(env, e.seq_at_rise));
  out.Set("seqAtFall", Number::New(env, e.seq_at_fall));
  out.Set("rise", point(env, e.x_rise, e.y_rise));
  out.Set("fall", point(env, e.x_fall, e.y_fall));
  return out;
}

Napi::Object decodeExposure(Napi::Env env, const Packet::Exposure &x) {
  auto out = Object::New(env);
  out.Set("id", Number::New(env, x.id));
  out.Set("frameId", Number::New(env, x.frame_id));
  out.Set("cameras", cameras(env, x.cameras));
  out.Set("status", String::New(env, nameOf(STATUS, x.status)));
  out.Set("tTrigger", big(env, x.t_trigger));
  out.Set("tRelease", big(env, x.t_release));
  const Packet::EyeStrobe left = x.eyes[Packet::LANE_L];
  const Packet::EyeStrobe right = x.eyes[Packet::LANE_R];
  out.Set("left", decodeEye(env, left));
  out.Set("right", decodeEye(env, right));
  out.Set("maxLateWriteUs", Number::New(env, x.max_late_write_us));
  out.Set("clamped", cameras(env, x.clamped));
  return out;
}

Napi::Value lane(Napi::Env env, uint8_t lane) {
  if (lane == Packet::LANE_L)
    return String::New(env, "L");
  if (lane == Packet::LANE_R)
    return String::New(env, "R");
  return env.Null();
}

Napi::Object decodeFault(Napi::Env env, const Packet::Fault &f) {
  auto out = Object::New(env);
  out.Set("kind", String::New(env, nameOf(FAULT, f.kind)));
  out.Set("lane", lane(env, f.lane));
  out.Set("count", Number::New(env, f.count));
  out.Set("at", big(env, f.at));
  out.Set("seq", Number::New(env, f.seq));
  out.Set("value", Number::New(env, f.value));
  return out;
}

Napi::Object decodeRecordHeader(Napi::Env env, const Calibration::Header &h) {
  auto out = Object::New(env);
  out.Set("kind", nameOrNumber(env, nameOf(RECORD_KIND, h.kind), h.kind));
  out.Set("schema", Number::New(env, h.schema));
  out.Set("subject",
          nameOrNumber(env, nameOf(SUBJECT, h.subject), h.subject));
  out.Set("length", Number::New(env, h.length));
  out.Set("id", String::New(env, hex(h.id, sizeof(h.id))));
  out.Set("cameraSerial", Number::New(env, h.camera_serial));
  out.Set("crc32", Number::New(env, h.crc32));
  return out;
}

Napi::Object decodeStore(Napi::Env env, Packet::StoreOp op,
                         const Response &response) {
  using Packet::StoreOp;
  const auto *bytes = response.payload.data();
  const size_t size = response.payload.size();
  auto out = Object::New(env);
  out.Set("op", String::New(env, nameOf(STORE_OP, unsigned(op))));
  if (size < 1 || bytes[0] != uint8_t(op))
    throw std::runtime_error("STORE reply does not echo its operation");
  switch (op) {
  case StoreOp::List: {
    const auto head = prefixAs<Packet::StoreListReply>(response, "STORE list");
    if (size != sizeof(head) + head.count * sizeof(Packet::StoreEntry))
      throw std::runtime_error("Malformed STORE list reply");
    out.Set("revision", Number::New(env, head.revision));
    out.Set("digest", Number::New(env, head.digest));
    out.Set("total", Number::New(env, head.total));
    out.Set("first", Number::New(env, head.first));
    auto entries = Array::New(env, head.count);
    for (uint32_t i = 0; i < head.count; i++) {
      Packet::StoreEntry entry;
      std::memcpy(&entry, bytes + sizeof(head) + i * sizeof(entry),
                  sizeof(entry));
      auto o = decodeRecordHeader(env, entry.header);
      o.Set("status", String::New(env, nameOf(RECORD_STATUS, entry.status)));
      entries.Set(i, o);
    }
    out.Set("entries", entries);
    return out;
  }
  case StoreOp::Read: {
    const auto head = prefixAs<Packet::StoreReadReply>(response, "STORE read");
    if (size != sizeof(head) + head.count)
      throw std::runtime_error("Malformed STORE read reply");
    out.Set("revision", Number::New(env, head.revision));
    out.Set("index", Number::New(env, head.index));
    out.Set("offset", Number::New(env, head.offset));
    out.Set("total", Number::New(env, head.total));
    auto data = ArrayBuffer::New(env, head.count);
    if (head.count)
      std::memcpy(data.Data(), bytes + sizeof(head), head.count);
    out.Set("bytes", data);
    return out;
  }
  case StoreOp::Write: {
    const auto head = prefixAs<Packet::StoreWrite>(response, "STORE write");
    if (size != sizeof(head))
      throw std::runtime_error("Malformed STORE write reply");
    out.Set("offset", Number::New(env, head.offset));
    out.Set("count", Number::New(env, head.count));
    return out;
  }
  default: {
    const auto ack = prefixAs<Packet::StoreAck>(response, "STORE");
    if (size != sizeof(ack))
      throw std::runtime_error("Malformed STORE reply");
    out.Set("revision", Number::New(env, ack.revision));
    out.Set("digest", Number::New(env, ack.digest));
    return out;
  }
  }
}

Napi::Object decodeBindReply(Napi::Env env, const Packet::BindReply &r) {
  auto out = Object::New(env);
  auto results = Array::New(env, Calibration::ROLES);
  for (uint32_t i = 0; i < Calibration::ROLES; i++)
    results.Set(i, String::New(env, nameOf(BIND_RESULT, r.results[i])));
  out.Set("results", results);
  out.Set("reassigned", Number::New(env, r.reassigned));
  out.Set("revision", Number::New(env, r.revision));
  return out;
}

const char *failureName(Failure failure) {
  switch (failure) {
  case Failure::None: return "none";
  case Failure::Rejected: return "rejected";
  case Failure::Closed: return "closed";
  case Failure::Timeout: return "timeout";
  case Failure::Lost: return "lost";
  case Failure::Malformed: return "malformed";
  case Failure::QueueFull: return "queueFull";
  case Failure::WriteError: return "writeError";
  }
  return "unknown";
}

Napi::Value errorOf(Napi::Env env, const Response &response) {
  if (response.failure != Failure::Rejected) {
    auto error = Napi::Error::New(env, response.reason).Value();
    error.Set("failure", String::New(env, failureName(response.failure)));
    return error;
  }
  const auto code = static_cast<unsigned>(response.status);
  auto error = Napi::Error::New(
                   env, response.reason.empty() ? nameOf(STATUS, code)
                                                : response.reason)
                   .Value();
  error.Set("code", Number::New(env, code));
  error.Set("status", String::New(env, nameOf(STATUS, code)));
  return error;
}

// ---- JS bridge --------------------------------------------------------------

using Decoder = std::function<Napi::Value(Napi::Env, const Response &)>;

// JS-side state shared with link callbacks. The references are touched on
// the JS thread only. After env cleanup starts (`live` false), completions
// park their futures for destroy() instead of dispatching.
struct Bridge : Shared<Bridge> {
  explicit Bridge(Napi::Env env) : env(env) {}
  const Napi::Env env;
  std::mutex mtx;
  bool live = true;
  std::vector<Dispatcher::Future::Ptr> orphans;
  Napi::FunctionReference onState, onExposure, onFault, onLog, onClosed;

  void reset() {
    onState.Reset();
    onExposure.Reset();
    onFault.Reset();
    onLog.Reset();
    onClosed.Reset();
  }
};

void settle(Napi::Env env, Dispatcher::Future &future, const Decoder &decode,
            const Response &response) {
  bool ok = response.ok();
  Napi::Value value;
  try {
    value = ok ? decode(env, response) : errorOf(env, response);
  } catch (const Napi::Error &e) {
    ok = false;
    value = e.Value();
  } catch (const std::exception &e) {
    ok = false;
    value = Napi::Error::New(env, e.what()).Value();
  }
  try {
    if (ok)
      future.Resolve(value);
    else
      future.Reject(value);
  } catch (const std::exception &e) {
    ERROR("Controller request settle failed: %s", e.what());
  }
}

Controller::Completion completion(Bridge::Ptr bridge,
                                  Dispatcher::Future::Ptr future,
                                  Decoder decode) {
  return [bridge = std::move(bridge), future = std::move(future),
          decode = std::move(decode)](Response &&response) mutable {
    auto pending = std::move(future);
    {
      std::scoped_lock lk(bridge->mtx);
      if (!bridge->live) {
        bridge->orphans.push_back(std::move(pending));
        return;
      }
    }
    Dispatcher::tryDispatch(
        bridge->env, [pending = std::move(pending), decode = std::move(decode),
                      response = std::move(response)](Napi::Env env) {
          settle(env, *pending, decode, response);
        });
  };
}

template <typename Make>
void forward(const Bridge::Ptr &bridge, Napi::FunctionReference Bridge::*slot,
             Make make, bool once = false) {
  {
    std::scoped_lock lk(bridge->mtx);
    if (!bridge->live)
      return;
  }
  Dispatcher::tryDispatch(bridge->env, [bridge, slot, once,
                                        make = std::move(make)](
                                           Napi::Env env) {
    auto &ref = (*bridge).*slot;
    if (ref.IsEmpty())
      return;
    try {
      auto callback = ref.Value();
      if (once)
        ref.Reset();
      callback.Call({make(env)});
    } catch (const Napi::Error &e) {
      ERROR("Controller push handler failed: %s", e.Message().c_str());
    } catch (const std::exception &e) {
      ERROR("Controller push handler failed: %s", e.what());
    }
  });
}

uint32_t u32(const Napi::Value &value, const char *what) {
  if (!value.IsNumber())
    throw std::invalid_argument(std::string(what) + " must be a number");
  const double v = value.As<Number>().DoubleValue();
  if (!(v >= 0 && v <= 0xFFFFFFFFu) || v != std::floor(v))
    throw std::invalid_argument(std::string(what) +
                                " must be an integer in 0..2^32-1");
  return static_cast<uint32_t>(v);
}

Isolated<Napi::FunctionReference> deviceConstructor;

} // namespace

class DeviceObject : public ObjectWrap<DeviceObject> {
public:
  static Function Init(Napi::Env env) {
    auto cls = DefineClass(env, "Device",
                           {
                               INSTANCE_GETTER(DeviceObject, connected),
                               INSTANCE_GETTER(DeviceObject, stats),
                               INSTANCE_METHOD(DeviceObject, verifyVersion),
                               INSTANCE_METHOD(DeviceObject, state),
                               INSTANCE_METHOD(DeviceObject, enable),
                               INSTANCE_METHOD(DeviceObject, disable),
                               INSTANCE_METHOD(DeviceObject, setBias),
                               INSTANCE_METHOD(DeviceObject, setLogLevel),
                               INSTANCE_METHOD(DeviceObject, store),
                               INSTANCE_METHOD(DeviceObject, bind),
                               INSTANCE_METHOD(DeviceObject, onState),
                               INSTANCE_METHOD(DeviceObject, onExposure),
                               INSTANCE_METHOD(DeviceObject, onFault),
                               INSTANCE_METHOD(DeviceObject, onLog),
                               INSTANCE_METHOD(DeviceObject, onClosed),
                               INSTANCE_METHOD(DeviceObject, close),
                           });
    deviceConstructor.get(env) = Napi::Persistent(cls);
    return cls;
  }

  DeviceObject(const CallbackInfo &info)
      : ObjectWrap<DeviceObject>(info), env_(info.Env()),
        bridge_(Bridge::create(info.Env())) {
    const auto fd = SerialOpen(info);
    if (fd < 0)
      return;
    link_ = Controller::Link::create(fd);
    auto bridge = bridge_;
    stateSub_ = link_->onState([bridge](const Packet::State &s) {
      forward(bridge, &Bridge::onState,
              [s](Napi::Env env) { return decodeState(env, s); });
    });
    exposureSub_ = link_->onExposure([bridge](const Packet::Exposure &x) {
      forward(bridge, &Bridge::onExposure,
              [x](Napi::Env env) { return decodeExposure(env, x); });
    });
    faultSub_ = link_->onFault([bridge](const Packet::Fault &f) {
      forward(bridge, &Bridge::onFault,
              [f](Napi::Env env) { return decodeFault(env, f); });
    });
    logSub_ = link_->onLog([bridge](const std::string &text) {
      forward(bridge, &Bridge::onLog, [text](Napi::Env env) {
        return String::New(env, text);
      });
    });
    closedSub_ = link_->onClosed([bridge](const std::string &reason) {
      forward(
          bridge, &Bridge::onClosed,
          [reason](Napi::Env env) { return String::New(env, reason); }, true);
    });
    std::weak_ptr<Controller::Link> weak = link_;
    link_->setHostProbe([weak, env = env_] {
      Dispatcher::tryDispatch(env, [weak](Napi::Env) {
        if (auto link = weak.lock())
          link->hostAlive();
      });
    });
  }

  ~DeviceObject() {
    Cleanup::remove(env_, cleanupHook_);
    destroy(false);
  }

  Controller::Link::Ptr link() const {
    return link_ && link_->connected() ? link_ : nullptr;
  }

private:
  const Napi::Env env_;
  const Bridge::Ptr bridge_;
  Controller::Link::Ptr link_;
  Controller::Listeners<Packet::State>::Subscription stateSub_;
  Controller::Listeners<Packet::Exposure>::Subscription exposureSub_;
  Controller::Listeners<Packet::Fault>::Subscription faultSub_;
  Controller::Listeners<std::string>::Subscription logSub_;
  Controller::Listeners<std::string>::Subscription closedSub_;
  bool destroyed_ = false;
  Cleanup::UID cleanupHook_ =
      Cleanup::add(env_, [this] { destroy(true); }, "DeviceObject");

  // Never enters JS: it runs from env cleanup hooks and finalizers too.
  void destroy(bool cleanup) noexcept {
    if (destroyed_)
      return;
    destroyed_ = true;
    bridge_->reset();
    if (cleanup) {
      std::scoped_lock lk(bridge_->mtx);
      bridge_->live = false;
    }
    stateSub_.cancel();
    exposureSub_.cancel();
    faultSub_.cancel();
    logSub_.cancel();
    closedSub_.cancel();
    if (link_)
      link_->close();
    std::vector<Dispatcher::Future::Ptr> orphans;
    std::scoped_lock lk(bridge_->mtx);
    orphans.swap(bridge_->orphans);
  }

  Napi::Value request(Method method, Property property, const void *payload,
                      size_t size, Decoder decode) {
    auto future = Dispatcher::Future::create(env_);
    auto promise = future->Promise();
    if (!link_) {
      future->Reject(Napi::Error::New(env_, "serial port closed").Value());
      return promise;
    }
    link_->request(method, property, payload, size,
                   completion(bridge_, future, std::move(decode)));
    return promise;
  }

  template <typename T>
  Napi::Value request(Method method, const T &payload, Decoder decode) {
    return request(method, T::PROPERTY, &payload, sizeof(T), std::move(decode));
  }

  GET(connected) {
    return Boolean::New(info.Env(), link_ && link_->connected());
  }

  GET(stats) {
    auto env = info.Env();
    const auto s = link_ ? link_->stats() : Controller::Stats{};
    auto out = Object::New(env);
    out.Set("txBytes", Number::New(env, double(s.txBytes)));
    out.Set("rxBytes", Number::New(env, double(s.rxBytes)));
    out.Set("txPackets", Number::New(env, double(s.txPackets)));
    out.Set("rxPackets", Number::New(env, double(s.rxPackets)));
    out.Set("outqBytes", Number::New(env, s.outqBytes));
    out.Set("outqHighWater", Number::New(env, s.outqHighWater));
    out.Set("outqSupported", Boolean::New(env, s.outqSupported));
    out.Set("txSoftFail", Number::New(env, double(s.txSoftFail)));
    out.Set("inFlight", Number::New(env, s.inFlight));
    out.Set("txQueuedBytes", Number::New(env, double(s.txQueuedBytes)));
    out.Set("keepAlives", Number::New(env, double(s.keepAlives)));
    out.Set("staleReplies", Number::New(env, double(s.staleReplies)));
    out.Set("rxCorrupted", Number::New(env, double(s.rxCorrupted)));
    out.Set("lostReplies", Number::New(env, double(s.lostReplies)));
    out.Set("motionDeadlineMs", Number::New(env, double(s.motionDeadlineNs) / 1e6));
    auto rtt = Object::New(env);
    rtt.Set("p50", Number::New(env, s.ackRttMs.p50));
    rtt.Set("p95", Number::New(env, s.ackRttMs.p95));
    rtt.Set("max", Number::New(env, s.ackRttMs.max));
    rtt.Set("count", Number::New(env, double(s.ackRttMs.count)));
    rtt.Set("baselineP50", Number::New(env, s.ackRttMs.baselineP50));
    out.Set("ackRttMs", rtt);
    return out;
  }

  FN(verifyVersion) {
    return request(
        Method::GET, Property::VERSION, nullptr, 0,
        [](Napi::Env env, const Response &response) -> Napi::Value {
          const auto v = payloadAs<Packet::Version>(response, "VERSION");
          using namespace Protocol::Version;
          if (v.major != Major || v.minor != Minor || v.patch != Patch)
            throw std::runtime_error(
                "Controller firmware " + std::to_string(v.major) + "." +
                std::to_string(v.minor) + "." + std::to_string(v.patch) +
                " is incompatible. Flash firmware " + std::to_string(Major) +
                "." + std::to_string(Minor) + "." + std::to_string(Patch) +
                ".");
          return decodeVersion(env, v);
        });
  }

  FN(state) {
    return request(Method::GET, Property::STATE, nullptr, 0,
                   [](Napi::Env env, const Response &response) -> Napi::Value {
                     return decodeState(env,
                                        payloadAs<Packet::State>(response, "STATE"));
                   });
  }

  static Napi::Value enableReply(Napi::Env env, const Response &response) {
    return decodeEnableReply(
        env, payloadAs<Packet::EnableReply>(response, "ENABLE"));
  }

  FN(enable) {
    auto env = info.Env();
    try {
      Packet::Enable payload{};
      payload.enable = 1;
      payload.profile = uint8_t(Packet::Profile::Baseline);
      if (info.Length() > 0 && info[0].IsObject()) {
        const auto options = info[0].As<Object>();
        if (options.Has("profile") && !options.Get("profile").IsUndefined())
          payload.profile = uint8_t(indexOf(
              PROFILE, options.Get("profile").ToString().Utf8Value(),
              "profile"));
      }
      return request(Method::SET, payload, enableReply);
    }
    JS_EXCEPT(env.Undefined())
  }

  FN(disable) {
    Packet::Enable payload{};
    payload.enable = 0;
    payload.profile = uint8_t(Packet::Profile::Baseline);
    return request(Method::SET, payload, enableReply);
  }

  FN(setBias) {
    auto env = info.Env();
    try {
      const auto code = u32(info[0], "bias");
      if (code > Protocol::Limits::DAC_MAX)
        throw std::invalid_argument("bias must be a DAC code in 0..65535");
      Packet::Bias payload{};
      payload.bias = static_cast<uint16_t>(code);
      return request(Method::SET, payload,
                     [](Napi::Env env, const Response &response) -> Napi::Value {
                       return Number::New(
                           env, payloadAs<Packet::Bias>(response, "BIAS").bias);
                     });
    }
    JS_EXCEPT(env.Undefined())
  }

  FN(setLogLevel) {
    auto env = info.Env();
    try {
      Packet::LogLevel payload{};
      payload.level = convert<Packet::LogLevel::Level>(
          info[0].ToString().Utf8Value());
      return request(Method::SET, payload,
                     [](Napi::Env env, const Response &response) -> Napi::Value {
                       return String::New(
                           env, convert<std::string>(
                                    payloadAs<Packet::LogLevel>(response, "LOG_LEVEL").level));
                     });
    }
    JS_EXCEPT(env.Undefined())
  }

  // store(op, body?): `body` is the request after the op byte.
  FN(store) {
    auto env = info.Env();
    try {
      const auto op = static_cast<Packet::StoreOp>(
          indexOf(STORE_OP, info[0].ToString().Utf8Value(), "STORE op"));
      std::vector<uint8_t> payload{uint8_t(op)};
      if (info.Length() > 1 && !info[1].IsUndefined()) {
        if (!isBufferLike(info[1]))
          throw std::invalid_argument("STORE body must be buffer like");
        const auto body = bufferView(info[1]);
        payload.insert(payload.end(), body.data, body.data + body.size);
      }
      const auto method =
          op == Packet::StoreOp::List || op == Packet::StoreOp::Read
              ? Method::GET
              : Method::SET;
      return request(method, Property::STORE, payload.data(), payload.size(),
                     [op](Napi::Env env, const Response &response) {
                       return Napi::Value(decodeStore(env, op, response));
                     });
    }
    JS_EXCEPT(env.Undefined())
  }

  FN(bind) {
    auto env = info.Env();
    try {
      if (!info[0].IsObject())
        throw std::invalid_argument("bind expects { serials, reassign?, role? }");
      const auto options = info[0].As<Object>();
      const auto serials = options.Get("serials");
      if (!serials.IsArray() ||
          serials.As<Array>().Length() != Calibration::ROLES)
        throw std::invalid_argument("serials must list the L, R and C serials");
      Packet::Bind payload{};
      for (uint32_t i = 0; i < Calibration::ROLES; i++)
        payload.serials[i] = u32(serials.As<Array>().Get(i), "serial");
      payload.reassign = options.Get("reassign").ToBoolean().Value() ? 1 : 0;
      payload.role = 0;
      if (options.Has("role") && !options.Get("role").IsUndefined()) {
        payload.role = uint8_t(
            indexOf(SUBJECT, options.Get("role").ToString().Utf8Value(), "role"));
        if (payload.role >= Calibration::ROLES)
          throw std::invalid_argument("role must be L, R or C");
      }
      return request(Method::SET, payload,
                     [](Napi::Env env, const Response &response) -> Napi::Value {
                       return decodeBindReply(
                           env, payloadAs<Packet::BindReply>(response, "BIND"));
                     });
    }
    JS_EXCEPT(env.Undefined())
  }

  Napi::Value subscribe(const CallbackInfo &info,
                        Napi::FunctionReference Bridge::*slot) {
    auto env = info.Env();
    auto &ref = (*bridge_).*slot;
    if (info.Length() < 1 || info[0].IsNull() || info[0].IsUndefined()) {
      ref.Reset();
      return env.Undefined();
    }
    if (!info[0].IsFunction())
      JS_THROW(TypeError, "expects a callback or null", env.Undefined());
    if (destroyed_)
      return env.Undefined();
    ref = Napi::Persistent(info[0].As<Function>());
    return env.Undefined();
  }

  FN(onState) { return subscribe(info, &Bridge::onState); }
  FN(onExposure) { return subscribe(info, &Bridge::onExposure); }
  FN(onFault) { return subscribe(info, &Bridge::onFault); }
  FN(onLog) { return subscribe(info, &Bridge::onLog); }
  FN(onClosed) { return subscribe(info, &Bridge::onClosed); }

  FN(close) {
    destroy(false);
    return info.Env().Undefined();
  }
};

Controller::Link::Ptr Controller::linkOf(const Napi::Value &device) {
  if (!device.IsObject())
    return nullptr;
  const auto env = device.Env();
  const auto &ctor = deviceConstructor.get(env);
  if (ctor.IsEmpty() || !device.As<Object>().InstanceOf(ctor.Value()))
    return nullptr;
  auto *self = ObjectWrap<DeviceObject>::Unwrap(device.As<Object>());
  return self ? self->link() : nullptr;
}

// Test only: openpty() -> { fd: master, path: slave }. A Device opens the
// slave by path; the test speaks the controller side on the non-blocking
// master.
static FN(__serialTestPty) {
  auto env = info.Env();
#ifdef _WIN32
  JS_THROW(Error, "__serialTestPty is unsupported on Windows", env.Undefined());
#else
  int master = -1, slave = -1;
  char path[128] = {0};
  JS_ASSERT(openpty(&master, &slave, path, nullptr, nullptr) == 0, Error,
            "openpty failed: " + std::string(std::strerror(errno)),
            env.Undefined());
  ::close(slave);
  ::fcntl(master, F_SETFL, ::fcntl(master, F_GETFL) | O_NONBLOCK);
  auto out = Object::New(env);
  out.Set("fd", Number::New(env, master));
  out.Set("path", String::New(env, path));
  return out;
#endif
}

// Test only: the line discipline flags of the tty behind `fd`.
static FN(__serialTermios) {
  auto env = info.Env();
#ifdef _WIN32
  JS_THROW(Error, "__serialTermios is unsupported on Windows", env.Undefined());
#else
  termios tty{};
  JS_ASSERT(tcgetattr(convert<int>(info[0]), &tty) == 0, Error,
            "tcgetattr failed: " + std::string(std::strerror(errno)),
            env.Undefined());
  auto out = Object::New(env);
  const auto flag = [&](const char *name, tcflag_t field, tcflag_t bit) {
    out.Set(name, Boolean::New(env, (field & bit) != 0));
  };
  flag("IGNBRK", tty.c_iflag, IGNBRK);
  flag("BRKINT", tty.c_iflag, BRKINT);
  flag("IGNPAR", tty.c_iflag, IGNPAR);
  flag("PARMRK", tty.c_iflag, PARMRK);
  flag("INPCK", tty.c_iflag, INPCK);
  flag("ISTRIP", tty.c_iflag, ISTRIP);
  flag("INLCR", tty.c_iflag, INLCR);
  flag("IGNCR", tty.c_iflag, IGNCR);
  flag("ICRNL", tty.c_iflag, ICRNL);
  flag("IXON", tty.c_iflag, IXON);
  flag("IXOFF", tty.c_iflag, IXOFF);
  flag("IXANY", tty.c_iflag, IXANY);
  flag("IMAXBEL", tty.c_iflag, IMAXBEL);
  flag("OPOST", tty.c_oflag, OPOST);
  flag("ECHO", tty.c_lflag, ECHO);
  flag("ECHONL", tty.c_lflag, ECHONL);
  flag("ICANON", tty.c_lflag, ICANON);
  flag("ISIG", tty.c_lflag, ISIG);
  flag("IEXTEN", tty.c_lflag, IEXTEN);
  flag("PARENB", tty.c_cflag, PARENB);
  flag("CSTOPB", tty.c_cflag, CSTOPB);
  flag("CRTSCTS", tty.c_cflag, CRTSCTS);
  flag("CREAD", tty.c_cflag, CREAD);
  flag("CLOCAL", tty.c_cflag, CLOCAL);
  out.Set("CS8", Boolean::New(env, (tty.c_cflag & CSIZE) == CS8));
  out.Set("VMIN", Number::New(env, tty.c_cc[VMIN]));
  out.Set("VTIME", Number::New(env, tty.c_cc[VTIME]));
  return out;
#endif
}

// Test only: issues HALT, SEGMENTS and TRIGGERS through the native link from
// a foreign thread and resolves with the three decoded results.
static FN(__linkSelfTest) {
  auto env = info.Env();
  auto link = Controller::linkOf(info[0]);
  if (!link)
    JS_THROW(TypeError, "__linkSelfTest expects an open Device",
             env.Undefined());
  struct Results {
    std::mutex mtx;
    int remaining = 3;
    Dispatcher::Future::Ptr future;
    Controller::Result<Packet::HaltAck> halt;
    Controller::Result<Packet::SegmentsAck> segments;
    Controller::Result<Packet::TriggersAck> triggers;
  };
  auto results = std::make_shared<Results>();
  results->future = Dispatcher::Future::create(env);
  auto promise = results->future->Promise();
  auto finish = [results, env](auto assign) {
    Dispatcher::Future::Ptr future;
    {
      std::scoped_lock lk(results->mtx);
      assign(*results);
      if (--results->remaining == 0)
        future = std::move(results->future);
    }
    if (!future)
      return;
    Dispatcher::tryDispatch(env, [results, future](Napi::Env env) {
      auto out = Object::New(env);
      auto failure = [&](const Response &r) -> Napi::Value {
        return r.ok() ? env.Null() : errorOf(env, r);
      };
      {
        const auto &r = results->halt;
        auto o = Object::New(env);
        o.Set("error", failure(r.response));
        o.Set("now", big(env, r.ack.now));
        auto tails = Array::New(env, Packet::LANES);
        for (uint32_t i = 0; i < Packet::LANES; i++)
          tails.Set(i, Number::New(env, uint32_t(r.ack.tail_seq[i])));
        o.Set("tailSeq", tails);
        o.Set("tailId", Number::New(env, r.ack.tail_id));
        auto poses = Array::New(env, Packet::LANES);
        for (uint32_t i = 0; i < Packet::LANES; i++) {
          auto pose = Array::New(env, 2);
          pose.Set(0u, Number::New(env, r.ack.x[i]));
          pose.Set(1u, Number::New(env, r.ack.y[i]));
          poses.Set(i, pose);
        }
        o.Set("pose", poses);
        out.Set("halt", o);
      }
      {
        const auto &r = results->segments;
        auto o = Object::New(env);
        o.Set("error", failure(r.response));
        o.Set("lane", Number::New(env, r.ack.lane));
        o.Set("now", big(env, r.ack.now));
        o.Set("playingSeq", Number::New(env, r.ack.playing_seq));
        o.Set("tailSeq", Number::New(env, r.ack.tail_seq));
        o.Set("free", Number::New(env, r.ack.free));
        o.Set("x", Number::New(env, r.ack.x));
        o.Set("y", Number::New(env, r.ack.y));
        out.Set("segments", o);
      }
      {
        const auto &r = results->triggers;
        auto o = Object::New(env);
        o.Set("error", failure(r.response));
        o.Set("now", big(env, r.ack.now));
        o.Set("tailId", Number::New(env, r.ack.tail_id));
        o.Set("free", Number::New(env, r.ack.free));
        out.Set("triggers", o);
      }
      future->Resolve(out);
    });
  };
  std::thread sender([link, finish] {
    link->halt([finish](auto &&r) {
      finish([&](Results &s) { s.halt = std::move(r); });
    });
    Packet::SegmentsHeader head{};
    head.lane = Packet::LANE_R;
    head.count = 2;
    head.first_seq = 7;
    head.t_start = 1'000'000;
    const Packet::Segment segments[2] = {{500, 1, 2, 3, 4, 5, 6},
                                         {1000, -1, -2, -3, -4, -5, -6}};
    link->segments(head, segments, [finish](auto &&r) {
      finish([&](Results &s) { s.segments = std::move(r); });
    });
    Packet::TriggersHeader triggerHead{};
    triggerHead.count = 1;
    triggerHead.first_id = 3;
    const Packet::Trigger trigger{2'000'000, 1500,
                                  Packet::CAM_L | Packet::CAM_R};
    link->triggers(triggerHead, &trigger, [finish](auto &&r) {
      finish([&](Results &s) { s.triggers = std::move(r); });
    });
  });
  sender.join();
  return promise;
}

static Napi::Object limits(Napi::Env env) {
  auto out = Object::New(env);
#define LIMIT(NAME)                                                            \
  out.Set(#NAME, Number::New(env, double(::Protocol::Limits::NAME)))
  LIMIT(LEASE_US);
  LIMIT(DAC_MAX);
  LIMIT(DAC_FULL_SCALE_VOLTS);
  LIMIT(D_PER_VOLT);
  LIMIT(DIFFERENTIAL_VOLTS);
  LIMIT(D_MAX);
  LIMIT(NEUTRAL_BIAS);
  LIMIT(BIAS_MIN);
  LIMIT(BIAS_MAX);
  LIMIT(SLEW_D_PER_MS);
  LIMIT(ACCELERATION_D_PER_MS2);
  LIMIT(TICK_HZ);
  LIMIT(TICK_US);
  LIMIT(TICK_TOLERANCE_US);
  LIMIT(STEP_PER_TICK_D);
  LIMIT(JOIN_STEP_D_PER_MS);
  LIMIT(LANE_SEGMENTS);
  LIMIT(SEGMENTS_PER_PACKET);
  LIMIT(SPLICE_LEAD_US);
  LIMIT(TRIGGER_QUEUE);
  LIMIT(TRIGGERS_PER_PACKET);
  LIMIT(TRIGGER_TOLERANCE_US);
  LIMIT(STROBE_MARGIN_US);
  LIMIT(BASELINE_FILTER_HZ);
  LIMIT(FCLK_PER_FILTER_HZ);
  LIMIT(LIFTED_FILTER_HZ_MAX);
  LIMIT(LIFTED_TILT_DERATING);
  LIMIT(ENABLE_INTERVAL_US);
  LIMIT(BIAS_INTERVAL_US);
  LIMIT(STORE_COMMIT_INTERVAL_US);
  LIMIT(BIND_INTERVAL_US);
  LIMIT(WATCHDOG_RESETS_SAFE);
  LIMIT(STORE_RECORD_BYTES);
  LIMIT(STORE_RECORDS);
  LIMIT(STORE_CHUNK_BYTES);
  LIMIT(STORE_LIST_ENTRIES);
#undef LIMIT
  out.Freeze();
  return out;
}

void exportControllerModule(Napi::Env env, Napi::Object &exports) {
  exports.Set("Device", DeviceObject::Init(env));
  auto protocol = Object::New(env);
  auto version = Object::New(env);
  version.Set("major", Number::New(env, Protocol::Version::Major));
  version.Set("minor", Number::New(env, Protocol::Version::Minor));
  version.Set("patch", Number::New(env, Protocol::Version::Patch));
  version.Freeze();
  protocol.Set("Version", version);
  protocol.Set("Limits", limits(env));
  auto status = Object::New(env);
  for (unsigned i = 0; i < STATUS.size(); i++)
    status.Set(STATUS[i], Number::New(env, i));
  status.Freeze();
  protocol.Set("Status", status);
  protocol.Freeze();
  exports.Set("Protocol", protocol);
  exports.Set("__serialTestPty",
              Function::New<__serialTestPty>(env, "__serialTestPty"));
  exports.Set("__serialTermios",
              Function::New<__serialTermios>(env, "__serialTermios"));
  exports.Set("__linkSelfTest",
              Function::New<__linkSelfTest>(env, "__linkSelfTest"));
}
