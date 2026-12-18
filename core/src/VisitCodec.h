// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
#pragma once

#include <napi.h>
#include <Protocol/Packet.h>
#include <array>
#include <cmath>
#include <cstring>
#include <limits>

namespace VisitWire {
using namespace Packet::Visit;
namespace L = ::Protocol::Limits;
using Args = const Napi::CallbackInfo &;

template <typename T> T number(Napi::Value value) {
  const double n = value.As<Napi::Number>().DoubleValue();
  if (!(n >= 0 && n <= static_cast<double>(std::numeric_limits<T>::max()) &&
        n <= 9007199254740991.0 && std::floor(n) == n))
    throw Napi::RangeError::New(value.Env(), "Invalid unsigned visit field");
  return static_cast<T>(n);
}

template <typename T> Napi::ArrayBuffer bytes(Napi::Env env, const T &value, size_t extra = 0) {
  auto out = Napi::ArrayBuffer::New(env, sizeof(T) + extra);
  std::memcpy(out.Data(), &value, sizeof(T));
  return out;
}

template <typename T> T read(Napi::Value arg) {
  auto data = arg.As<Napi::ArrayBuffer>();
  if (data.ByteLength() != sizeof(T))
    throw Napi::Error::New(arg.Env(), "Invalid visit reply length");
  T value;
  std::memcpy(&value, data.Data(), sizeof(T));
  return value;
}

inline Key key(Op op, Args a) {
  return {op, number<uint32_t>(a[0]), number<uint32_t>(a[1])};
}

inline Napi::Value data(Args a) {
  const auto rows = a[3].As<Napi::Uint32Array>();
  const auto count = rows.ElementLength() / 9;
  if (rows.TypedArrayType() != napi_uint32_array || rows.ElementLength() % 9 ||
      !count || count > L::VISIT_CHUNK_SAMPLES)
    throw Napi::RangeError::New(a.Env(), "Invalid visit chunk");
  using Sample = Packet::Command::TrajectorySample;
  auto out = bytes(a.Env(), Data{key(DATA, a), number<uint16_t>(a[2]), uint8_t(count)}, count * sizeof(Sample));
  auto *dst = static_cast<uint8_t *>(out.Data()) + sizeof(Data);
  for (size_t i = 0; i < count; ++i) {
    const auto *src = rows.Data() + i * 9;
    Sample sample{};
    sample.t_offset = src[0];
    for (size_t j = 0; j < 4; ++j) {
      if (src[j + 1] > UINT16_MAX || src[j + 5] > UINT16_MAX)
        throw Napi::RangeError::New(a.Env(), "Invalid visit DAC code");
      sample.left.ch[j] = src[j + 1];
      sample.right.ch[j] = src[j + 5];
    }
    std::memcpy(dst + i * sizeof(Sample), &sample, sizeof(Sample));
  }
  return out;
}

template <typename T> Napi::Array pose(Napi::Env env, const T &packet) {
  auto result = Napi::Array::New(env, 8);
  for (unsigned i = 0; i < 4; ++i) {
    result.Set(i, packet.left.ch[i]);
    result.Set(i + 4, packet.right.ch[i]);
  }
  return result;
}

inline Napi::Value parseStatus(Args a) {
  auto s = read<Status>(a[0]);
  if (s.op != number<uint8_t>(a[1]) || s.reserved || (s.flags & ~(CLOSED | STOPPING)))
    throw Napi::Error::New(a.Env(), "Incompatible visit controller reply");
  auto o = Napi::Object::New(a.Env());
  o.Set("closed", bool(s.flags & CLOSED));
  o.Set("stopping", bool(s.flags & STOPPING));
  o.Set("fault", s.fault);
  o.Set("run", s.run);
  o.Set("active", s.active);
  o.Set("queued", s.queued);
  o.Set("staged", s.staged);
  o.Set("finished", s.finished);
  o.Set("accepted", s.accepted);
  o.Set("events", s.events);
  o.Set("nowUs", double(s.now));
  o.Set("maxMarkers", L::VISIT_MARKERS);
  o.Set("maxSamples", L::VISIT_SAMPLES);
  o.Set("maxDurationUs", L::VISIT_MAX_DURATION_US);
  o.Set("pose", pose(a.Env(), s));
  return o;
}

inline Napi::Value parseEvent(Args a) {
  const auto e = read<Event>(a[0]);
  constexpr const char *names[] = {"started", "finished", "cancelled", "fault", "marker"};
  if (e.tag != EVENT_TAG || e.kind >= std::size(names))
    throw Napi::Error::New(a.Env(), "Invalid visit event");
  auto o = Napi::Object::New(a.Env());
  o.Set("kind", names[e.kind]);
  o.Set("status", e.status);
  if (e.marker == UINT8_MAX) o.Set("marker", a.Env().Null());
  else o.Set("marker", e.marker);
  o.Set("run", e.run);
  o.Set("visit", e.visit);
  o.Set("frameId", e.frameId);
  o.Set("atUs", double(e.at));
  o.Set("triggerUs", double(e.trigger));
  o.Set("triggerEndUs", double(e.release));
  auto edges = Napi::Object::New(a.Env());
  for (unsigned i = 0; i < 2; ++i) {
    const auto edge = e.eyes[i];
    if (!edge.rise && !edge.fall) continue;
    auto value = Napi::Object::New(a.Env());
    value.Set("riseUs", double(edge.rise));
    value.Set("fallUs", double(edge.fall));
    edges.Set(i ? "R" : "L", value);
  }
  o.Set("edges", edges);
  o.Set("pose", pose(a.Env(), e));
  return o;
}

inline Napi::Value control(Args a) {
  const auto op = number<uint8_t>(a[0]);
  switch (op) {
  case STATUS: return bytes(a.Env(), std::array<uint8_t, 2>{STATUS, 1});
  case STOP: return bytes(a.Env(), RunKey{STOP, number<uint32_t>(a[1])});
  case DISCARD:
  case SEAL:
  case QUEUE_NEXT: {
    Key k{op, number<uint32_t>(a[1]), number<uint32_t>(a[2])};
    if (op == DISCARD) return bytes(a.Env(), k);
    return bytes(a.Env(), Seal{k, number<uint32_t>(a[3])});
  }
  default: throw Napi::TypeError::New(a.Env(), "Unknown visit control operation");
  }
}
} // namespace VisitWire

static Napi::Object visitCodec(Napi::Env env) {
  using namespace VisitWire;
  auto obj = Napi::Object::New(env);
  obj.Set("keyBytes", sizeof(Key));
  obj.Set("sealBytes", sizeof(Seal));
  obj.Set("control", Napi::Function::New(env, control));
  obj.Set("begin", Napi::Function::New(env, [](Args a) {
    return bytes(a.Env(), Begin{key(BEGIN, a), number<uint32_t>(a[2]), number<uint64_t>(a[3]),
      number<uint32_t>(a[4]), number<uint16_t>(a[5]), number<uint16_t>(a[6]), number<uint8_t>(a[7])});
  }));
  obj.Set("data", Napi::Function::New(env, VisitWire::data));
  obj.Set("reuse", Napi::Function::New(env, [](Args a) {
    return bytes(a.Env(), Reuse{key(REUSE, a), number<uint32_t>(a[2]), number<uint32_t>(a[3])});
  }));
  obj.Set("mark", Napi::Function::New(env, [](Args a) {
    return bytes(a.Env(), Mark{key(MARK, a), number<uint8_t>(a[2]), number<uint8_t>(a[3]),
                               number<uint32_t>(a[4]), number<uint32_t>(a[5])});
  }));
  obj.Set("digest", Napi::Function::New(env, [](Args a) {
    auto list = a[0].As<Napi::Array>();
    uint32_t hash = DIGEST_SEED;
    for (uint32_t i = 0; i < list.Length(); ++i) {
      auto p = list.Get(i).As<Napi::ArrayBuffer>();
      hash = digest(hash, static_cast<const uint8_t *>(p.Data()), p.ByteLength());
    }
    return Napi::Number::New(a.Env(), hash);
  }));
  obj.Set("isEvent", Napi::Function::New(env, [](Args a) {
    auto p = a[0].As<Napi::ArrayBuffer>();
    return Napi::Boolean::New(a.Env(), p.ByteLength() == sizeof(Event) &&
                               *static_cast<const uint8_t *>(p.Data()) == EVENT_TAG);
  }));
  obj.Set("parseStatus", Napi::Function::New(env, parseStatus));
  obj.Set("parseEvent", Napi::Function::New(env, parseEvent));
  return obj;
}
